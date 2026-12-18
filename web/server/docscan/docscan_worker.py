#!/usr/bin/env python3
"""Persistent document-scan worker (JSON lines on stdin/stdout).

Turns a phone photograph of a paper document into a page that looks like the
original printout: the sheet found and cut out of whatever it was lying on,
curl and perspective flattened, form lines straightened, then rendered at
300 DPI as pure black (#000000) ink on pure white (#FFFFFF) paper. Each step
only moves, scales or classifies the photo's own pixels — nothing is redrawn,
generated or "repaired", so text, signatures, stamps and barcodes are what the
camera saw. Captures that are too blurry, too small, washed out by glare or
partly covered are flagged for the driver to retake.

Everything is CPU-only, NumPy + OpenCV, no model weights:

  * Page geometry: `dewarping/` (vendored PINTO0309/doc-dewarping, MIT) fits
    a curved-page surface to the text lines and form rules and unrolls it;
    the sheet itself is then found as the largest bright, colorless region
    (so a clipboard clip, a sheet underneath or a busy desk don't hide it) and
    each side snapped onto the real paper edge.
  * Cleanup: background normalization (estimate the paper's own shading and
    divide it out, as Leptonica does), then a per-area tone mapping that
    sends paper to pure white and ink to solid black while every letter
    keeps the shape the camera saw — no hard cut, so print never comes out
    jagged or blobby — then speck removal by connected-component size.
  * Output: a lossless grayscale PNG tagged 300 DPI (grays only on the thin
    antialiased rim of each stroke), and on request a PDF wrapped around it
    losslessly by img2pdf.

One long-lived process answers requests from server/services/docscan.ts, so
imports and warm-up are paid once, not per photo.
"""

from __future__ import annotations

import json
import os
import sys
import traceback

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from dewarping.dewarp import dewarp_image  # noqa: E402
from dewarping.options import make_options  # noqa: E402

ENGINE = 'docscan-classical'
ENGINE_VERSION = '4.4'

# Tilt the deskew pass will correct; past this it is more likely a page
# photographed on purpose at an angle than a crooked shot.
_MAX_DESKEW_DEG = 20.0
_MIN_DESKEW_DEG = 0.3

# Phone photos are 12 MP and up; past this the geometry steps gain nothing.
_MAX_WORKING_DIM = 4000

# A detected quad outside this share of the frame is more likely noise (a
# sticker, a shadow) or the frame's own border than an actual page.
_MIN_QUAD_AREA_FRAC = 0.25
_MAX_QUAD_AREA_FRAC = 0.97
# A real page photographed at a normal angle has corners close to square.
_MIN_CORNER_ANGLE_DEG = 65.0
_MAX_CORNER_ANGLE_DEG = 115.0

# 11 inches at 300 DPI: a letter page's long side. Pages are scaled to it,
# but never enlarged more than twice — past that the detail isn't there.
_TARGET_LONG_SIDE = 3300
_MAX_UPSCALE = 2.0
# Below this the page's own pixels can't carry fine print.
_LOW_RESOLUTION_LONG_SIDE = 1500


class RestoreQualityError(ValueError):
    """The pipeline ran but the result does not look like a usable scan."""


def _version() -> str:
    return ENGINE_VERSION


def _auto_canny(gray: np.ndarray, sigma: float = 0.33) -> np.ndarray:
    """Canny thresholds derived from the image's own brightness instead of
    a fixed pair tuned to one sample photo — real phone photos span very
    different exposures and this needs to hold up across all of them."""
    median = float(np.median(gray))
    lower = int(max(0, (1.0 - sigma) * median))
    upper = int(min(255, (1.0 + sigma) * median))
    return cv2.Canny(gray, lower, upper)


def _order_quad(pts: np.ndarray) -> np.ndarray:
    pts = pts.reshape(4, 2).astype(np.float32)
    s = pts.sum(axis=1)
    diff = pts[:, 0] - pts[:, 1]
    ordered = np.zeros((4, 2), dtype=np.float32)
    ordered[0] = pts[np.argmin(s)]       # top-left
    ordered[2] = pts[np.argmax(s)]       # bottom-right
    ordered[1] = pts[np.argmax(diff)]    # top-right
    ordered[3] = pts[np.argmin(diff)]    # bottom-left
    return ordered


def _corner_angles_deg(ordered: np.ndarray) -> list[float]:
    """The interior angle at each of the four ordered corners, in order."""
    angles = []
    n = len(ordered)
    for i in range(n):
        prev_pt, curr_pt, next_pt = ordered[(i - 1) % n], ordered[i], ordered[(i + 1) % n]
        v1, v2 = prev_pt - curr_pt, next_pt - curr_pt
        cos_angle = np.dot(v1, v2) / (np.linalg.norm(v1) * np.linalg.norm(v2) + 1e-6)
        angles.append(float(np.degrees(np.arccos(np.clip(cos_angle, -1.0, 1.0)))))
    return angles


def _find_document_quad(bgr: np.ndarray) -> np.ndarray | None:
    """The page's own four corners, if the photo shows them (a background
    visible around the page) and the candidate actually looks like a page
    seen at a normal angle. Returns None for a close-up edge-to-edge shot,
    a cluttered background with no clean boundary, or anything else that
    does not clearly look like a rectangular page — in all of those cases
    it is safer to leave the frame alone than to warp to a wrong guess."""
    h, w = bgr.shape[:2]
    scale = 1000.0 / max(h, w)
    small = cv2.resize(bgr, (max(1, int(w * scale)), max(1, int(h * scale))))

    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    gray = cv2.bilateralFilter(gray, 9, 60, 60)
    edges = _auto_canny(gray)
    edges = cv2.dilate(edges, np.ones((5, 5), np.uint8), iterations=1)

    contours, _ = cv2.findContours(edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    contours = sorted(contours, key=cv2.contourArea, reverse=True)[:8]

    frame_area = small.shape[0] * small.shape[1]
    for c in contours:
        area = cv2.contourArea(c)
        if area < _MIN_QUAD_AREA_FRAC * frame_area or area > _MAX_QUAD_AREA_FRAC * frame_area:
            continue
        peri = cv2.arcLength(c, True)
        approx = cv2.approxPolyDP(c, 0.02 * peri, True)
        if len(approx) != 4 or not cv2.isContourConvex(approx):
            continue
        ordered = _order_quad(approx)
        angles = _corner_angles_deg(ordered)
        if any(a < _MIN_CORNER_ANGLE_DEG or a > _MAX_CORNER_ANGLE_DEG for a in angles):
            continue
        return (ordered / scale).astype(np.float32)
    return None


def _paper_mask(small: np.ndarray) -> np.ndarray | None:
    """Which pixels of a small copy of the photo are the sheet. Paper is
    bright and colorless, but a shadow can make half of it darker than the
    desk, so brightness alone isn't trusted: it only seeds GrabCut, which
    then separates paper from surroundings by color and brightness together
    and follows the sheet into its shadowed part."""
    h, w = small.shape[:2]
    hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
    value = cv2.GaussianBlur(hsv[:, :, 2], (0, 0), 2)
    _, bright = cv2.threshold(value, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    colorless = hsv[:, :, 1] < 45
    seed = (bright > 0) & colorless
    k = max(5, int(min(h, w) * 0.03) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (k, k))
    seed = cv2.morphologyEx(seed.astype(np.uint8) * 255, cv2.MORPH_CLOSE, kernel) > 0

    mask = np.full((h, w), cv2.GC_PR_BGD, np.uint8)
    mask[(colorless & (value > 40))] = cv2.GC_PR_FGD
    mask[seed] = cv2.GC_PR_FGD
    core = cv2.erode(seed.astype(np.uint8), kernel, iterations=2) > 0
    mask[core] = cv2.GC_FGD
    band = max(2, int(min(h, w) * 0.015))
    mask[:band, :] = cv2.GC_BGD
    mask[-band:, :] = cv2.GC_BGD
    mask[:, :band] = cv2.GC_BGD
    mask[:, -band:] = cv2.GC_BGD
    if not (mask == cv2.GC_FGD).any():
        return None
    try:
        cv2.grabCut(small, mask, None, np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64), 4, cv2.GC_INIT_WITH_MASK)
    except cv2.error:
        return None
    paper = ((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD)).astype(np.uint8) * 255
    # Close fills the printing back in; open cuts thin bridges to other things.
    paper = cv2.morphologyEx(paper, cv2.MORPH_CLOSE, kernel)
    paper = cv2.morphologyEx(paper, cv2.MORPH_OPEN, kernel)
    return paper


def _find_paper_quad(bgr: np.ndarray) -> np.ndarray | None:
    """The page as the sheet itself rather than its outline, so a clipboard
    clip across the top, a sheet underneath or a busy background doesn't
    hide it the way it hides the page's edges. Corners come from the
    sheet's hull, then each side is snapped onto the strongest paper-to-
    background edge nearby (`_snap_sides`)."""
    h, w = bgr.shape[:2]
    scale = 520.0 / max(h, w)
    small = cv2.resize(bgr, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
    mask = _paper_mask(small)
    if mask is None:
        return None
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
    if count < 2:
        return None
    biggest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    share = stats[biggest, cv2.CC_STAT_AREA] / float(small.shape[0] * small.shape[1])
    if share < 0.15 or share > 0.97:
        return None
    blob = (labels == biggest).astype(np.uint8) * 255
    contours, _ = cv2.findContours(blob, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    contour = max(contours, key=cv2.contourArea)
    hull = cv2.convexHull(contour)
    perimeter = cv2.arcLength(hull, True)
    quad = None
    for eps in np.linspace(0.01, 0.08, 15):
        approx = cv2.approxPolyDP(hull, eps * perimeter, True)
        if len(approx) == 4:
            quad = approx
            break
    if quad is None:
        quad = cv2.boxPoints(cv2.minAreaRect(contour)).reshape(4, 1, 2)
    ordered = _order_quad(quad)
    if any(a < 60 or a > 120 for a in _corner_angles_deg(ordered)):
        return None
    snapped = _snap_sides(bgr, ordered / scale)
    if snapped is None or any(a < _MIN_CORNER_ANGLE_DEG or a > _MAX_CORNER_ANGLE_DEG for a in _corner_angles_deg(snapped)):
        return (ordered / scale).astype(np.float32)
    return snapped


def _snap_sides(bgr: np.ndarray, quad: np.ndarray) -> np.ndarray | None:
    """Move each side of a rough page outline onto the line, within a small
    band and a few degrees of tilt, where paper meets background: bright
    just inside, darker across a wide strip outside. The wide strip is what
    keeps a printed table border (a thin dark rule on white) from passing
    for the page's edge."""
    h, w = bgr.shape[:2]
    scale = 1000.0 / max(h, w)
    small = cv2.resize(bgr, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
    gray = cv2.GaussianBlur(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY), (0, 0), 1.5).astype(np.float32)
    sh, sw = gray.shape
    q = _order_quad(quad) * scale
    center = q.mean(axis=0)
    band = 0.06 * max(sh, sw)
    ts = np.linspace(0.12, 0.88, 60)

    def strip(points: np.ndarray, normal: np.ndarray, lo: float, hi: float) -> np.ndarray:
        rows = []
        for k in np.linspace(lo, hi, 5):
            p = points + k * normal
            xs = np.clip(p[:, 0].astype(int), 0, sw - 1)
            ys = np.clip(p[:, 1].astype(int), 0, sh - 1)
            rows.append(gray[ys, xs])
        return np.mean(rows, axis=0)

    lines = []
    for i in range(4):
        a, b = q[i], q[(i + 1) % 4]
        length = float(np.linalg.norm(b - a))
        if length < 10:
            return None
        along = (b - a) / length
        inward = np.array([-along[1], along[0]])
        if np.dot(center - (a + b) / 2, inward) < 0:
            inward = -inward
        best = None
        for angle in np.radians(np.linspace(-4, 4, 9)):
            c, s = np.cos(angle), np.sin(angle)
            tilt = np.array([c * along[0] - s * along[1], s * along[0] + c * along[1]])
            normal = np.array([-tilt[1], tilt[0]])
            if np.dot(normal, inward) < 0:
                normal = -normal
            mid = (a + b) / 2
            for offset in np.linspace(-band * 0.4, band, 50):
                points = mid + offset * normal + np.outer((ts - 0.5) * length, tilt)
                score = float(np.percentile(strip(points, normal, 2, 10) - strip(points, normal, -16, -3), 30))
                if best is None or score > best[0]:
                    best = (score, mid + offset * normal, tilt)
        if best is None or best[0] < 12:
            return None
        lines.append(best)

    corners = []
    for i in range(4):
        (_, p1, d1), (_, p2, d2) = lines[(i - 1) % 4], lines[i]
        matrix = np.array([d1, -d2]).T
        if abs(np.linalg.det(matrix)) < 1e-6:
            return None
        t = np.linalg.solve(matrix, p2 - p1)
        corners.append(p1 + t[0] * d1)
    return (_order_quad(np.array(corners, dtype=np.float32)) / scale).astype(np.float32)


def _trim(page: np.ndarray, share: float = 0.008) -> np.ndarray:
    """Shave a sliver off every side so a hair of background left at the
    page's edge doesn't print as a dark border."""
    h, w = page.shape[:2]
    dy, dx = int(h * share), int(w * share)
    return page[dy:h - dy, dx:w - dx] if dy and dx else page


def _warp_to_quad(bgr: np.ndarray, quad: np.ndarray) -> np.ndarray:
    ordered = _order_quad(quad)
    (tl, tr, br, bl) = ordered
    out_w = max(int(max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl))), 100)
    out_h = max(int(max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr))), 100)
    dst = np.array([[0, 0], [out_w - 1, 0], [out_w - 1, out_h - 1], [0, out_h - 1]], dtype=np.float32)
    matrix = cv2.getPerspectiveTransform(ordered, dst)
    return cv2.warpPerspective(bgr, matrix, (out_w, out_h))


def _deskew_small_angle(bgr: np.ndarray) -> np.ndarray:
    """Vote for the dominant line angle with a Hough transform over text/
    rule-line edges. More robust than a minAreaRect over all foreground
    pixels, which a single soft shadow blob (almost no hard edges, so Hough
    already discounts it) can otherwise drag off in the wrong direction."""
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(gray, 50, 150)
    lines = cv2.HoughLinesP(
        edges, 1, np.pi / 360, threshold=80,
        minLineLength=max(40, min(bgr.shape[:2]) // 6), maxLineGap=20,
    )
    if lines is None or len(lines) < 3:
        return bgr

    angles = []
    for x1, y1, x2, y2 in lines.reshape(-1, 4):
        dx, dy = int(x2) - int(x1), int(y2) - int(y1)
        if dx == 0 and dy == 0:
            continue
        angle = np.degrees(np.arctan2(dy, dx))
        # Fold to the nearest horizontal or vertical axis so both text
        # baselines and vertical margins vote on the same page rotation.
        folded = ((angle + 45) % 90) - 45
        if abs(folded) <= _MAX_DESKEW_DEG:
            angles.append(folded)
    if len(angles) < 3:
        return bgr

    angle = float(np.median(angles))
    if abs(angle) < _MIN_DESKEW_DEG or abs(angle) > _MAX_DESKEW_DEG:
        return bgr
    h, w = bgr.shape[:2]
    matrix = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    return cv2.warpAffine(bgr, matrix, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)



# ---- Reading the photo -----------------------------------------------------

def load_image(path: str) -> np.ndarray:
    """The photo upright, as BGR. Pillow applies the iPhone's orientation
    tag and, with pillow-heif installed, reads HEIC; OpenCV is the fallback."""
    try:
        from PIL import Image, ImageOps
        try:
            from pillow_heif import register_heif_opener
            register_heif_opener()
        except ImportError:
            pass
        with Image.open(path) as opened:
            upright = ImageOps.exif_transpose(opened).convert('RGB')
            return cv2.cvtColor(np.asarray(upright), cv2.COLOR_RGB2BGR)
    except Exception:
        image = cv2.imread(path, cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError('could not decode the image')
        return image


def _downscale_for_working(bgr: np.ndarray) -> np.ndarray:
    h, w = bgr.shape[:2]
    longest = max(h, w)
    if longest <= _MAX_WORKING_DIM:
        return bgr
    scale = _MAX_WORKING_DIM / longest
    return cv2.resize(bgr, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)


def strip_caption_band(bgr: np.ndarray) -> np.ndarray:
    """A page saved earlier may already carry the black caption band; take
    it off before cleaning the page again so it isn't doubled."""
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY) if bgr.ndim == 3 else bgr
    dark = (gray < 40).mean(axis=1)
    bottom = len(dark)
    while bottom > 0 and dark[bottom - 1] > 0.8:
        bottom -= 1
    # Only a band of real height counts; a dark bottom margin of a few rows doesn't.
    if len(dark) - bottom >= max(20, len(dark) // 40) and bottom > len(dark) // 2:
        # The band's white text leaves a few lighter rows; step past the whole block.
        return bgr[:bottom]
    return bgr


# ---- Finding and flattening the page ---------------------------------------

def _straightness(bgr: np.ndarray) -> float:
    """How straight and square the page's lines are: dark ink pulled into
    rows and columns. Straight rules and text lines pile up into sharp peaks
    in the row and column sums; curled ones smear out. Higher is straighter."""
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY) if bgr.ndim == 3 else bgr
    scale = 900.0 / max(gray.shape[:2])
    gray = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    ink = cv2.adaptiveThreshold(gray, 1, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY_INV, 25, 12).astype(np.float32)
    total = float(ink.sum()) or 1.0
    rows, cols = ink.sum(axis=1) / total, ink.sum(axis=0) / total
    return float((rows ** 2).sum() * len(rows) + (cols ** 2).sum() * len(cols))


def _flatten(page: np.ndarray) -> tuple[np.ndarray, bool]:
    """The cropped page with curl unrolled by the vendored dewarper, kept
    only when it makes the page's lines measurably straighter — a flat page
    stays exactly as it was."""
    try:
        result = dewarp_image(page, use_line_term=True, debug=False, opts=make_options('default', interp='cubic', max_nfev=150, n_outlier_iter=1))
    except Exception:
        return page, False
    if result.params is None:
        return page, False
    out = result.rectified
    in_aspect = page.shape[0] / page.shape[1]
    if not 0.75 < (out.shape[0] / out.shape[1]) / in_aspect < 1.33:
        return page, False
    # The unrolled page can pick up a slip of background at its rim; find
    # the sheet again inside it.
    quad = _find_paper_quad(out)
    if quad is not None:
        out = _trim(_warp_to_quad(out, quad))
    if _straightness(out) < _straightness(page) * 1.03:
        return page, False
    return out, True


def locate_page(bgr: np.ndarray, cropped: bool, edge_fallback: bool) -> tuple[np.ndarray, str | None]:
    """The page alone, squared up and flattened, and how it was found."""
    if cropped:
        # The phone's own scanner already cut the page out and squared it.
        page, label = bgr, 'scanner'
    else:
        quad = _find_paper_quad(bgr)
        if quad is None and edge_fallback:
            quad = _find_document_quad(bgr)
        if quad is not None:
            page, label = _trim(_warp_to_quad(bgr, quad)), 'perspective'
        else:
            # No sheet edge in sight: the page fills the frame.
            page, label = bgr, None
    page, flattened = _flatten(page)
    if flattened:
        label = f'{label or "frame"}+dewarp'
    return page, label


# ---- Cleanup: background, black and white, specks --------------------------

def _background_normalize(gray: np.ndarray) -> np.ndarray:
    """Leptonica-style background normalization: estimate the paper's own
    brightness everywhere (closing erases the ink; done at low resolution
    since shading is smooth), then divide it out so all paper sits at white
    whatever the shadows and lighting were."""
    h, w = gray.shape[:2]
    small_scale = 1000.0 / max(h, w)
    small = cv2.resize(gray, (max(1, int(w * small_scale)), max(1, int(h * small_scale))), interpolation=cv2.INTER_AREA)
    # Wider than any stroke, so closing erases the print; narrow enough, and
    # only lightly smoothed, that a hard shadow edge stays a hard edge in the
    # estimate instead of leaving a dark band to be mistaken for a line.
    k = max(9, (min(small.shape[:2]) // 45) | 1)
    background = cv2.morphologyEx(small, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    background = cv2.GaussianBlur(background, (0, 0), k / 6)
    background = cv2.resize(background, (w, h), interpolation=cv2.INTER_CUBIC).astype(np.float32)
    flat = gray.astype(np.float32) / np.maximum(background, 1.0) * 255.0
    return np.clip(flat, 0, 255).astype(np.uint8)


def _paper_and_grain(g: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Each area's paper level, and how far above it a mark must reach to be
    more than that area's grain.

    Grain is not even across a page: where a hand or the phone shaded the
    paper, evening out the light multiplies the sensor's noise several times
    over. One page-wide noise figure left that grain to be stretched into a
    field of black specks. Both figures are measured per block, from the
    block's paper rather than its print: the paper level is the block's
    median, and the grain comes from the quieter quarter of its pixels,
    which print edges never reach. A grain patch must also span several
    blocks, so a block crowded with small type is not mistaken for one."""
    h, w = g.shape[:2]
    darkness = 255.0 - g[::2, ::2]
    grain = np.abs(darkness - cv2.GaussianBlur(darkness, (0, 0), 1.5))
    block = max(16, int(max(darkness.shape) / 40))
    bh, bw = max(1, darkness.shape[0] // block), max(1, darkness.shape[1] // block)
    block_h, block_w = darkness.shape[0] // bh, darkness.shape[1] // bw

    def per_block(values: np.ndarray, share: float) -> np.ndarray:
        cells = values[: bh * block_h, : bw * block_w].reshape(bh, block_h, bw, block_w)
        cells = cells.transpose(0, 2, 1, 3).reshape(bh, bw, -1)
        return np.percentile(cells, share, axis=2).astype(np.float32)

    # A block that is mostly ink (a solid black banner) has no paper to
    # measure; it is held to the page's own paper level instead.
    paper = per_block(darkness, 50)
    paper = np.minimum(paper, float(np.median(paper)) + 25.0)
    # The lower quartile of |grain| is 0.32 of its spread; the blur
    # left 1/1.6 of that spread in the difference.
    noise = np.maximum(1.5, 1.6 * per_block(grain, 25) / 0.32)
    square = np.ones((3, 3), np.uint8)
    noise = cv2.dilate(cv2.erode(noise, square), square)
    margin = np.maximum(20.0, 4.5 * noise)
    # A patch's margin reaches one block past it, so its edge is covered too.
    margin = cv2.dilate(margin, square)

    def spread(cells: np.ndarray) -> np.ndarray:
        return cv2.resize(cv2.GaussianBlur(cells, (0, 0), 1.0), (w, h), interpolation=cv2.INTER_LINEAR)

    return spread(paper), spread(margin)


def _scan_tone(flat: np.ndarray) -> np.ndarray:
    """Paper to pure #FFFFFF, ink to solid #000000, each letter keeping the
    shape the camera saw.

    No pixel is forced to black or white by a cut — that is what made print
    jagged or blobby. Instead each area gets its own tone mapping: its paper
    level (with a margin over the paper's measured grain) becomes pure
    white, its darkest nearby ink becomes pure black, and what lies between
    keeps its place on that scale. Stroke cores land on black, paper and its
    grain on white, and only the one-pixel rim of each stroke stays gray —
    the smooth edge of printed text. Faint print is deepened by the same
    rule, since its own area's darkest ink sets its black."""
    g = flat.astype(np.float32)
    darkness = 255.0 - g

    h, w = g.shape[:2]
    paper, margin = _paper_and_grain(g)

    # The darkest ink each area holds, spread smoothly.
    scale = 400.0 / max(h, w)
    small = cv2.resize(darkness, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
    reach = max(3, int(max(small.shape[:2]) * 0.03)) | 1
    ink = cv2.dilate(small, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (reach, reach)))
    ink = cv2.GaussianBlur(ink, (0, 0), reach / 2.0)
    ink = cv2.resize(ink, (w, h), interpolation=cv2.INTER_LINEAR)

    white = 255.0 - (paper + margin)
    # Where an area holds no real ink, keep a wide range so grain isn't stretched into marks.
    black = np.clip(255.0 - ink, 0.0, white - 70.0)

    # A light unsharp mask restores the crispness the lens softened.
    crisp = cv2.addWeighted(g, 1.4, cv2.GaussianBlur(g, (0, 0), 1.2), -0.4, 0)
    level = np.clip((crisp - black) / (white - black), 0.0, 1.0)
    return (np.power(level, 0.85) * 255.0).astype(np.uint8)


def _despeckle(bw: np.ndarray, dpi: float) -> tuple[np.ndarray, bool]:
    """Drop isolated specks too small to be print (dust, sensor noise),
    slivers of background left along the rim, and solid dark masses
    reaching in from the page's edge — a clipboard clip,
    a thumb, the edge of something lying on the page. The latter means part
    of the page was covered, so it is reported for a retake."""
    ink = (bw < 128).astype(np.uint8)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)
    h, w = bw.shape[:2]
    speck = max(4, int(6 * (dpi / 300.0) ** 2))
    thick = 0.02 * min(h, w)
    x, y, cw, ch, area = (stats[:, i] for i in range(5))
    touches = (x == 0) | (y == 0) | (x + cw >= w) | (y + ch >= h)
    # A sliver of background, the sheet's own edge or a curled edge's
    # shadow along the rim: lying entirely in the outer margin, and either
    # touching the edge or running along much of the side.
    band_x, band_y = 0.04 * w, 0.04 * h
    side = (x + cw <= band_x) | (x >= w - band_x)
    top_bottom = (y + ch <= band_y) | (y >= h - band_y)
    rim = (side | top_bottom) & (touches | (side & (ch > 0.1 * h)) | (top_bottom & (cw > 0.1 * w)))
    remove = ((area <= speck) & (np.maximum(cw, ch) <= 4)) | rim
    remove[0] = False
    obstructed = False
    out = bw.copy()
    if remove.any():
        out[remove[labels]] = 255

    # Something lying on the page and reaching in from its edge — a clipboard
    # clip, a thumb — is far thicker than any pen stroke or printed rule, so
    # an opening with a kernel wider than print keeps only such masses. They
    # can be joined to the form's own lines, so only the solid mass goes,
    # never the whole connected mark.
    k = max(9, int(thick * 0.6)) | 1
    solid = cv2.morphologyEx((out < 128).astype(np.uint8), cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    count, labels, stats, _ = cv2.connectedComponentsWithStats(solid, connectivity=8)
    margin = np.zeros((h, w), dtype=bool)
    mx, my = int(0.04 * w), int(0.04 * h)
    margin[:my, :] = margin[-my:, :] = True
    margin[:, :mx] = margin[:, -mx:] = True
    for i in range(1, count):
        x, y, bw_, bh, _area = stats[i]
        # Work inside the mass's own box (padded for the grow below).
        x0, y0, x1, y1 = max(0, x - 3), max(0, y - 3), min(w, x + bw_ + 3), min(h, y + bh + 3)
        blob = labels[y0:y1, x0:x1] == i
        region = out[y0:y1, x0:x1]
        inside = blob & ~margin[y0:y1, x0:x1]
        if not (x == 0 or y == 0 or x + bw_ >= w or y + bh >= h):
            # A heavy band lying wholly in the outer margin is the sheet's
            # rim or its shadow, not print.
            if not inside.any():
                region[blob] = 255
            continue
        if inside.sum() < 0.0005 * h * w:
            # Just the rim: the sheet's edge or its shadow.
            region[blob] = 255
            continue
        grown = cv2.dilate(blob.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
        region[grown & (region < 128)] = 255
        obstructed = True
    return out, obstructed


# ---- Capture quality --------------------------------------------------------

def _assess(page: np.ndarray, working_long_side: int, check_glare: bool) -> list[str]:
    """Reasons the driver should retake the photo, if any."""
    issues: list[str] = []
    gray = cv2.cvtColor(page, cv2.COLOR_BGR2GRAY) if page.ndim == 3 else page
    if max(gray.shape[:2]) < _LOW_RESOLUTION_LONG_SIDE or working_long_side < _LOW_RESOLUTION_LONG_SIDE:
        issues.append('low_resolution')
    # Focus: the strength of fine detail at a fixed size, measured only where
    # there is detail (blank paper is smooth whether in focus or not).
    scale = 1600.0 / max(gray.shape[:2])
    probe = cv2.resize(gray, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    laplace = np.abs(cv2.Laplacian(probe, cv2.CV_32F))
    detail = laplace[laplace > 4]
    if detail.size < probe.size * 0.005 or float(np.percentile(detail, 95)) < 22:
        issues.append('blurry')
    # Glare: a large blown-out hotspot (camera clipped at white) on paper
    # that is otherwise darker. Paper that is simply bright all over, or a
    # page already cleaned to white, is not glare.
    if check_glare:
        blown = (probe >= 252).astype(np.uint8)
        count, _, stats, _ = cv2.connectedComponentsWithStats(blown)
        if count > 1 and stats[1:, cv2.CC_STAT_AREA].max() > 0.04 * probe.size and blown.mean() < 0.5:
            issues.append('glare')
    return issues


def _assert_plausible_scan(result: np.ndarray) -> None:
    """A mis-found page or an empty frame comes out near-uniform; better to
    keep the photo as taken than store that."""
    if float(result.std()) < 8.0:
        raise RestoreQualityError('the result is almost perfectly flat — the page was likely not found')
    mean = float(result.mean())
    if mean < 25.0 or mean > 254.0:
        raise RestoreQualityError('the result is nearly all one tone')


# ---- The whole pass ---------------------------------------------------------

def restore_document_photo(bgr: np.ndarray, cropped: bool = False, legacy: bool = False) -> tuple[np.ndarray, dict]:
    """`cropped`: the phone's own document scanner already cut the page out.
    `legacy`: an image this server stored earlier (already cropped, maybe
    already captioned) rather than a fresh photo — the edge-only page finder
    is skipped there, since inside a page it would lock onto a table."""
    working = _downscale_for_working(bgr)
    if legacy:
        working = strip_caption_band(working)
    page, boundary = locate_page(working, cropped=cropped, edge_fallback=not legacy)
    page = _deskew_small_angle(page)

    issues = _assess(page, max(working.shape[:2]), check_glare=not (cropped or legacy))
    if boundary in (None, 'frame+dewarp') and not cropped and not legacy:
        issues.append('page_edges_not_found')

    gray = cv2.cvtColor(page, cv2.COLOR_BGR2GRAY) if page.ndim == 3 else page
    flat = _background_normalize(gray)
    long_side = max(flat.shape[:2])
    scale = min(_TARGET_LONG_SIDE / long_side, _MAX_UPSCALE)
    if abs(scale - 1.0) > 0.01:
        flat = cv2.resize(
            flat, None, fx=scale, fy=scale,
            interpolation=cv2.INTER_CUBIC if scale > 1 else cv2.INTER_AREA,
        )
    dpi = max(flat.shape[:2]) / 11.0
    bw = _scan_tone(flat)
    bw, obstructed = _despeckle(bw, dpi)
    if obstructed:
        issues.append('obstructed')
    _assert_plausible_scan(bw)
    return bw, {'boundary': boundary, 'dpi': int(round(min(dpi, 600))), 'issues': issues}


def write_image(path: str, image: np.ndarray, dpi: int, quality: int) -> None:
    """PNG (lossless, tagged with its DPI) for a cleaned page; JPEG otherwise."""
    from PIL import Image
    if image.ndim == 3 and np.array_equal(image[:, :, 0], image[:, :, 1]) and np.array_equal(image[:, :, 1], image[:, :, 2]):
        # A black-and-white page with its band: one channel is all it needs.
        image = image[:, :, 0]
    rgb = image if image.ndim == 2 else cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    picture = Image.fromarray(rgb)
    if path.lower().endswith('.png'):
        picture.save(path, format='PNG', dpi=(dpi, dpi), compress_level=6)
    else:
        picture.save(path, format='JPEG', quality=quality, dpi=(dpi, dpi))


def write_pdf(image_paths: list[str], out_path: str, dpi: int) -> None:
    """A PDF page per image at the given DPI. img2pdf embeds PNG and JPEG
    data as-is (no re-encoding); Pillow is the fallback if it is missing."""
    try:
        import img2pdf
        with open(out_path, 'wb') as handle:
            handle.write(img2pdf.convert(image_paths, layout_fun=img2pdf.get_fixed_dpi_layout_fun((dpi, dpi))))
    except ImportError:
        from PIL import Image
        pages = [Image.open(p).convert('L') for p in image_paths]
        pages[0].save(out_path, format='PDF', resolution=float(dpi), save_all=True, append_images=pages[1:])


# ---- Caption band -----------------------------------------------------------
# Work asks for the container, chassis, date and customer on every document
# photo. They go in a black band under the page (never over it), white text,
# laid out as label-over-value cells across the full width.

_FONT_DIRS = ('/usr/share/fonts/truetype/dejavu', '/usr/share/fonts/dejavu')


def _font(bold: bool, size: int):
    from PIL import ImageFont
    name = 'DejaVuSans-Bold.ttf' if bold else 'DejaVuSans.ttf'
    for folder in _FONT_DIRS:
        try:
            return ImageFont.truetype(f'{folder}/{name}', size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def add_caption_band(image: np.ndarray, fields: list[dict]) -> np.ndarray:
    """The page with a full-width black band under it holding each field as
    a small label over a large value, white on black, wrapping onto a second
    row when the page is too narrow for them all."""
    from PIL import Image, ImageDraw
    cells = [(str(f.get('label', '')).upper(), str(f.get('value', ''))) for f in fields if f.get('value')]
    if not cells:
        return image
    rgb = cv2.cvtColor(image, cv2.COLOR_GRAY2RGB) if image.ndim == 2 else cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    width = rgb.shape[1]
    unit = max(14, width // 40)
    label_font, value_font = _font(False, int(unit * 0.62)), _font(True, unit)
    pad, gap = unit, int(unit * 1.6)

    measure = ImageDraw.Draw(Image.new('RGB', (1, 1)))
    def text_width(text: str, font) -> int:
        box = measure.textbbox((0, 0), text, font=font)
        return box[2] - box[0]

    # Lay cells into rows that fit the width.
    rows: list[list[tuple[str, str, int]]] = [[]]
    used = 0
    for label, value in cells:
        cell = max(text_width(label, label_font), text_width(value, value_font))
        if rows[-1] and used + gap + cell > width - 2 * pad:
            rows.append([])
            used = 0
        used += (gap if rows[-1] else 0) + cell
        rows[-1].append((label, value, cell))

    label_h, value_h = int(unit * 0.62 * 1.25), int(unit * 1.25)
    row_h = label_h + int(unit * 0.2) + value_h
    band_h = pad * 2 + row_h * len(rows) + int(unit * 0.7) * (len(rows) - 1)
    band = Image.new('RGB', (width, band_h), (0, 0, 0))
    draw = ImageDraw.Draw(band)
    y = pad
    for row in rows:
        # Spread the cells evenly across the band.
        spare = (width - 2 * pad - sum(c for _, _, c in row)) / max(1, len(row) - 1) if len(row) > 1 else 0
        x = float(pad)
        for label, value, cell in row:
            draw.text((x, y), label, font=label_font, fill=(190, 190, 190))
            draw.text((x, y + label_h + int(unit * 0.2)), value, font=value_font, fill=(255, 255, 255))
            x += cell + spare
        y += row_h + int(unit * 0.7)

    combined = np.vstack([rgb, np.array(band)])
    return cv2.cvtColor(combined, cv2.COLOR_RGB2BGR)



def _reply(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def _handle(req: dict) -> dict:
    cmd = req.get('cmd') or 'restore'
    out_path = req.get('out_path')
    if cmd == 'pdf':
        paths = req.get('image_paths') or []
        if not paths or not out_path:
            raise ValueError('image_paths and out_path are required')
        write_pdf(paths, out_path, int(req.get('dpi') or 300))
        return {}

    image_path = req.get('image_path')
    if not image_path or not out_path:
        raise ValueError('image_path and out_path are required')
    src = load_image(image_path)
    if cmd == 'caption':
        # The photo as taken, with only the band added under it.
        result, meta = src, {'boundary': None, 'dpi': 72, 'issues': []}
    else:
        result, meta = restore_document_photo(src, cropped=bool(req.get('cropped')), legacy=bool(req.get('legacy')))
    if req.get('caption'):
        result = add_caption_band(result, req['caption'])
    write_image(out_path, result, meta['dpi'], int(req.get('quality') or 90))
    return {'width': int(result.shape[1]), 'height': int(result.shape[0]), 'meta': meta}


def main() -> int:
    _reply({'ok': True, 'event': 'ready', 'engine': ENGINE, 'engineVersion': _version()})
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as error:
            _reply({'ok': False, 'error': f'invalid request: {error}'})
            continue
        req_id = req.get('id')
        cmd = req.get('cmd') or 'restore'
        if cmd in ('quit', 'exit'):
            _reply({'ok': True, 'id': req_id, 'event': 'bye'})
            return 0
        if cmd in ('ping', 'health'):
            _reply({'ok': True, 'id': req_id, 'event': 'pong', 'engine': ENGINE, 'engineVersion': _version()})
            continue
        try:
            _reply({'ok': True, 'id': req_id, 'engine': ENGINE, 'engineVersion': _version(), **_handle(req)})
        except Exception as error:
            _reply({'ok': False, 'id': req_id, 'error': str(error), 'trace': traceback.format_exc()[-2000:]})
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        sys.stderr.write(f'docscan worker failed: {error}\n')
        traceback.print_exc()
        raise SystemExit(1)
