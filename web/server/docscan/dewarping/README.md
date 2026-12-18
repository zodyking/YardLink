# dewarping (vendored)

Curved-page and perspective correction from
[PINTO0309/doc-dewarping](https://github.com/PINTO0309/doc-dewarping)
(MIT, see LICENSE), commit `6aeefbc`. Classical computer vision only — NumPy and
OpenCV, no model weights. Copied unchanged except for leaving out the
command-line entry point; `docscan_worker.py` calls `dewarp_image`.
