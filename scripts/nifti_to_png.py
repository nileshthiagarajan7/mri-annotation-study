"""Convert a NIfTI MRI volume into a folder of axial PNG slices the app can serve.

Usage:
    pip install nibabel numpy pillow
    python scripts/nifti_to_png.py scan.nii.gz public/scans/<scan_id>

Only use de-identified (and, for head scans, defaced) volumes.

Coordinate mapping back to the volume (written to meta.json too):
    Slice files are named by z index. A point (x, y) on slice z in the app corresponds to
    voxel index (i, j, k) = (x, height - 1 - y, z) in the RAS-reoriented volume, and
    world/scanner coordinates = affine @ [i, j, k, 1].
"""
import json
import os
import sys

import nibabel as nib
import numpy as np
from PIL import Image


def main(src, out):
    img = nib.as_closest_canonical(nib.load(src))
    vol = img.get_fdata()
    lo, hi = np.percentile(vol, [1, 99.5])
    vol = (np.clip((vol - lo) / (hi - lo or 1), 0, 1) * 255).astype(np.uint8)

    os.makedirs(out, exist_ok=True)
    for z in range(vol.shape[2]):
        # rot90 puts anterior at the top for display; see the mapping in the docstring.
        Image.fromarray(np.rot90(vol[:, :, z])).save(os.path.join(out, f"{z:03d}.png"))

    with open(os.path.join(out, "meta.json"), "w") as f:
        json.dump(
            {
                "source": os.path.basename(src),
                "shape": list(vol.shape),
                "affine": img.affine.tolist(),
                "mapping": "voxel (i, j, k) = (x, shape[1] - 1 - y, z); world = affine @ [i, j, k, 1]",
            },
            f,
            indent=2,
        )
    print(f"Wrote {vol.shape[2]} slices to {out}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
