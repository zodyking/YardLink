#!/usr/bin/env python3
"""Persistent document-scan worker (JSON lines on stdin/stdout).

Turns a phone photo of a paper document into the crisp, flat, black-on-white
look of a page that actually went through a scanner: find the page and
square it up, correct a tilted frame, cancel shadows and uneven lighting,
then push the paper to clean white and the ink to clean black. Pure
OpenCV/NumPy — no model weights, no network, CPU-cheap — so it runs the same
way the OpenOCR worker does (server/ocr/openocr_worker.py): one long-lived
process reading requests and replying over stdout, started by
server/services/docscan.ts.

The output is black ink on white paper (adaptive Sauvola thresholding). A
color or gray photo of a paper document never reads as "a regular PDF" no
matter how clean it is — every familiar scanned business document (BOL,
EIR, gate ticket) is black ink on white paper. It is still
just a plain image (JPEG) afterward, same as any other photo, so it goes
out over SMS/MMS exactly as it did before.

Two failure modes matter more than fine-tuning the "look": (1) the page-
boundary detector locking onto the wrong rectangle — a shadow, a clipboard
edge, a dashboard — and warping the photo into garbage, and (2) the
thresholding finding nothing to work with (a near-uniform, out-of-focus,
or otherwise unreadable frame) and returning a flat gray rectangle. Both
are guarded here: boundary detection is gated on the candidate actually
looking like a rectangular page (size and corner angles), and the final
result is checked for implausible flatness before it is accepted —
`restore_document_photo` raises rather than hand back something worse than
the original photo, and the caller (server/services/docscan.ts, then
server/api/documents/index.post.ts) falls back to storing the original
photo untouched on any such failure.

This is deliberately a from-scratch classical pipeline rather than a port
of ZZZHANG-jx/DocRes: DocRes is a real neural restoration model (Restormer,
~CVPR 2024) with its own pretrained checkpoints hosted on OneDrive and a
PyTorch/CUDA-leaning inference path, which is not something that can be
verified or vendored correctly without actually running it against the real
weights — something this environment cannot do (no network to fetch torch
or the checkpoints, no GPU). A DocRes backend can still be dropped in later
behind this exact same `restore` command/response shape, once it can be run
and verified somewhere with the hardware and network it needs.
"""

from __future__ import annotations

import json
import sys
import traceback

import cv2
import numpy as np

ENGINE = 'docscan-classical'
ENGINE_VERSION = '3.0'

# A page this skewed is almost certainly not actually tilted on purpose.
_MAX_DESKEW_DEG = 20.0
_MIN_DESKEW_DEG = 0.3
# Downscale very large phone photos before the expensive steps; a cleaned-up
# document only needs to be sharp enough to read and to send by SMS/MMS.
_MAX_WORKING_DIM = 3200

# A detected quad outside this share of the frame is more likely noise (a
# sticker, a shadow) or the frame's own border than an actual page.
_MIN_QUAD_AREA_FRAC = 0.25
_MAX_QUAD_AREA_FRAC = 0.97
# A real page photographed at a normal angle has corners close to square;
# a far more acute or obtuse "corner" usually means the contour is not
# actually the page (part of a shadow, an overlapping object's edge).
_MIN_CORNER_ANGLE_DEG = 65.0
_MAX_CORNER_ANGLE_DEG = 115.0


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


def _find_paper_quad(bgr: np.ndarray) -> np.ndarray | None:
    """The page as the largest bright, colorless region of the photo — the
    sheet itself rather than its outline, so a clipboard clip across the
    top, a second sheet underneath or a busy background doesn't hide it the
    way it hides the page's edges. Corners come from the region's hull,
    then each side is snapped onto the strongest paper-to-background edge
    nearby (`_snap_sides`)."""
    h, w = bgr.shape[:2]
    scale = 800.0 / max(h, w)
    small = cv2.resize(bgr, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
    hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
    value = cv2.GaussianBlur(hsv[:, :, 2], (0, 0), 3)
    _, bright = cv2.threshold(value, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    mask = cv2.bitwise_and(bright, (hsv[:, :, 1] < 60).astype(np.uint8) * 255)
    k = max(9, int(min(small.shape[:2]) * 0.03) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (k, k))
    # Close fills the printing back in; open cuts thin bridges to other white things.
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, kernel)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
    if count < 2:
        return None
    biggest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    share = stats[biggest, cv2.CC_STAT_AREA] / float(small.shape[0] * small.shape[1])
    if share < 0.2 or share > 0.98:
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


def _illumination_correct(gray: np.ndarray) -> np.ndarray:
    """Estimate the paper's own shading with a morphological close (a
    structuring element wide enough to erase text strokes but narrow enough
    to leave the page's broad shadow/gradient intact), then divide it out.
    Unlike a Gaussian blur, text does not drag the local background
    estimate down near its own edges, so there is no halo — and dividing a
    (now flat) background by itself leaves it sitting right at white,
    which is what the contrast pass below needs to work with."""
    k = max(21, (min(gray.shape[:2]) // 10) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
    background = np.maximum(cv2.morphologyEx(gray.astype(np.float32), cv2.MORPH_CLOSE, kernel), 1.0)
    corrected = cv2.divide(gray.astype(np.float32), background, scale=255.0)
    return np.clip(corrected, 0, 255).astype(np.uint8)


def _binarize(flat: np.ndarray) -> np.ndarray:
    """Black ink on white paper, the way a scanner's document mode prints it:
    Sauvola's adaptive threshold (Sauvola & Pietikäinen 2000, the standard
    for document binarization) decides ink from paper against each pixel's
    own neighbourhood, so faint print in a shadow still counts as ink and a
    smudge of shading on paper still counts as paper. A narrow ramp around
    the threshold, instead of a hard cut, keeps letters' edges smooth
    rather than jagged."""
    g = flat.astype(np.float64)
    window = max(15, (min(g.shape[:2]) // 40) | 1)
    mean = cv2.boxFilter(g, -1, (window, window), borderType=cv2.BORDER_REPLICATE)
    square = cv2.boxFilter(g * g, -1, (window, window), borderType=cv2.BORDER_REPLICATE)
    std = np.sqrt(np.maximum(square - mean * mean, 0.0))
    threshold = mean * (1.0 + 0.18 * (std / 128.0 - 1.0))
    ramp = 10.0
    out = np.clip((g - threshold + ramp) / (2 * ramp), 0.0, 1.0) * 255.0
    # Lone specks of sensor noise on the paper go; strokes stay.
    return cv2.medianBlur(out.astype(np.uint8), 3)


def _upscale_small_page(gray: np.ndarray) -> np.ndarray:
    """A page that came out small (a far-off shot, a low-res upload) is
    enlarged before thresholding so letters have enough pixels to keep
    their shape."""
    longest = max(gray.shape[:2])
    if longest >= 2000:
        return gray
    factor = 2000.0 / longest
    return cv2.resize(gray, None, fx=factor, fy=factor, interpolation=cv2.INTER_CUBIC)


def _assert_plausible_scan(result: np.ndarray) -> None:
    """Catch the pipeline going badly wrong before handing back something
    worse than the original photo: a mis-detected boundary warped to
    garbage, or a frame (too dark, out of focus, nothing in it) the
    contrast pass had nothing to work with, both tend to come out as a
    near-uniform gray rectangle rather than a page with ink on it."""
    std = float(result.std())
    mean = float(result.mean())
    if std < 8.0:
        raise RestoreQualityError('the result is almost perfectly flat — the page was likely not found')
    # A real form is mostly white paper, so only an all-white page fails.
    if mean < 25.0 or mean > 253.5:
        raise RestoreQualityError('the result is nearly all one tone')


def _downscale_for_working(bgr: np.ndarray) -> np.ndarray:
    h, w = bgr.shape[:2]
    longest = max(h, w)
    if longest <= _MAX_WORKING_DIM:
        return bgr
    scale = _MAX_WORKING_DIM / longest
    return cv2.resize(bgr, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)


def restore_document_photo(bgr: np.ndarray, cropped: bool = False) -> tuple[np.ndarray, dict]:
    """`cropped` is for a page the phone's own document scanner already
    found and squared up: only the cleanup runs, since looking for a page
    inside a page would crop to a table on it."""
    working = _downscale_for_working(bgr)
    quad = None
    if not cropped:
        quad = _find_paper_quad(working)
        if quad is None:
            quad = _find_document_quad(working)
    if cropped:
        page = working
        applied = 'scanner'
    elif quad is not None:
        page = _trim(_warp_to_quad(working, quad))
        applied = 'perspective'
    else:
        page = _deskew_small_angle(working)
        applied = 'deskew'

    gray = _upscale_small_page(cv2.cvtColor(page, cv2.COLOR_BGR2GRAY))
    # Only a whisper of blur: enough to calm sensor grain, not to soften print.
    gray = cv2.GaussianBlur(gray, (0, 0), 0.6)
    flat = _illumination_correct(gray)
    final = _binarize(flat)
    _assert_plausible_scan(final)
    return final, {'boundary': applied}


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

        image_path = req.get('image_path')
        out_path = req.get('out_path')
        if not image_path or not out_path:
            _reply({'ok': False, 'id': req_id, 'error': 'image_path and out_path are required'})
            continue

        try:
            src = cv2.imread(image_path, cv2.IMREAD_COLOR)
            if src is None:
                raise ValueError('could not decode the image')
            if cmd == 'caption':
                result, meta = src, {'boundary': None}
            else:
                result, meta = restore_document_photo(src, cropped=bool(req.get('cropped')))
            if req.get('caption'):
                result = add_caption_band(result, req['caption'])
            quality = int(req.get('quality') or 90)
            ok = cv2.imwrite(out_path, result, [cv2.IMWRITE_JPEG_QUALITY, quality])
            if not ok:
                raise ValueError('could not write the restored image')
            _reply({
                'ok': True,
                'id': req_id,
                'engine': ENGINE,
                'engineVersion': _version(),
                'width': int(result.shape[1]),
                'height': int(result.shape[0]),
                'meta': meta,
            })
        except Exception as error:
            _reply({
                'ok': False,
                'id': req_id,
                'error': str(error),
                'trace': traceback.format_exc()[-2000:],
            })

    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        sys.stderr.write(f'docscan worker failed: {error}\n')
        traceback.print_exc()
        raise SystemExit(1)
