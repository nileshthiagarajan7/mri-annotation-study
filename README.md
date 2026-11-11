# MRI Tumor Annotation Study

A Prolific-ready web app for crowdsourcing tumor localization on MRI. Each scan is split across many participants: every participant sees **one slice** from each of a few scans, marks the tumor, rates their confidence, and is sent back to Prolific. Combining everyone's answers covers every slice of every scan.

## What participants do and what gets stored

Each answer is a **pixel mask**: the set of pixels the participant marked as tumor. What's shaded red on screen is exactly what's saved.

| Tool | What it does |
|---|---|
| **Brush** | Paints pixels. |
| **Circle / Box** | Everything inside counts. Drag the middle to move it, or a handle to resize it (boxes keep their aspect ratio). |
| **Eraser** | Removes brush paint. Clicking a circle or box outline with it deletes the shape. |
| **Undo** (Ctrl/⌘+Z), **Clear** | Undo every kind of edit. |

**Brush wins:** a circle or box with brush paint inside is shown as a dashed guide and isn't counted, so only the brushing inside it is saved. That lets people circle roughly and then paint precisely. There is one mark colour.

So: `mask = brush paint ∪ (circles/boxes with no brush paint inside)`. The shapes are saved too, each flagged `counted: true/false`, for analysis.

## Run locally

```bash
npm install
npm start                   # http://localhost:3000
```

The repo includes two real test scans (see [Adding scans](#adding-scans)). `npm run demo-scans` adds two small fake ones if you want them.

Without `DATABASE_URL` set, data is saved to `data/local-db.json`.

## Tests

```bash
npm test                                             # file store only
TEST_DATABASE_URL=postgres://... npm test            # also runs every test against Postgres
```

To run Postgres locally: `docker run --rm -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16`, then use `TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres`. **Never point `TEST_DATABASE_URL` at the real study database: the tests wipe it.**

GitHub Actions runs both on every push and pull request.

## Adding scans

Each folder in `public/scans/` is one scan, and the images in it are its slices, sorted by filename (`000.png`, `001.png`, …).

From NIfTI:

```bash
pip install nibabel numpy pillow
python scripts/nifti_to_png.py patient42.nii.gz public/scans/scan-042
```

Use neutral scan IDs like `scan-042`, because participants can see them. The script also writes `scan_meta/scan-042.json` (outside `public/`, so it's never served) with the source file name and affine matrix, which let you map app coordinates back to voxel and scanner space:
`voxel (i, j, k) = (x, height - 1 - y, z)`, `world = affine @ [i, j, k, 1]`.

The current test scans are two BraTS-PED cases (`scan_meta/` shows which is which). Their expert segmentations are deliberately not in the repo or in `public/`: never serve ground truth to participants. **Scans must be fully de-identified.** That means no DICOM headers, no names burned into the image, and defaced head volumes. Anyone with the study link can view them.

## Deploy to Railway

1. Push this folder to a GitHub repo.
2. On railway.com, create a **New Project**, choose **Deploy from GitHub repo**, and pick the repo.
3. In the project, choose **+ New**, then **Database**, then **PostgreSQL**.
4. In the web service's **Variables** tab, set:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (reference variable) |
   | `PROLIFIC_COMPLETION_CODE` | the code from your Prolific study |
   | `ADMIN_PASSWORD` | a long random string |
   | `SCANS_PER_PARTICIPANT` | how many scans each participant gets one slice from, e.g. `5` |
   | `SLICE_RESERVATION_MINUTES` | optional, default `120`. How long a slice stays reserved for someone who started but hasn't saved it. Set it to about your Prolific time limit. |

5. Under **Settings**, then **Networking**, choose **Generate Domain**.
6. Check `https://<your-domain>/healthz`. It should return `ok`.

## Prolific setup

- **Study URL:** `https://<your-domain>/`. Turn on "URL parameters" so Prolific appends `PROLIFIC_PID`, `STUDY_ID` and `SESSION_ID`.
- **Completion:** choose "redirect" and use the same code you set in `PROLIFIC_COMPLETION_CODE`.
- **Places:** to cover every slice once you need `total slices ÷ SCANS_PER_PARTICIPANT` participants. With the two 155-slice test scans and 5 per participant, each person gets 2 slices, so 155 people cover every slice once.
- **Devices:** restrict to desktop. Drawing works on tablets but is less precise.
- Run a soft launch with about 5 participants and check the export before the full launch.

## Getting the data

Exports need basic auth. The username can be anything, and the password is `ADMIN_PASSWORD`.

- `https://<your-domain>/admin/export.csv`: **one row per answer** (one image shown to one participant).
  - `z_slice`: the slice the participant saw. `num_slices` is the scan's total slice count.
  - `area_px`, `centroid_x`, `centroid_y`, and `bbox_x0`..`bbox_y1` (inclusive): computed from the mask, in pixel indices.
  - `mask_rle`: the mask itself, as space-separated run lengths over the image in row-major order, **starting with a run of unmarked pixels**: `zeros ones zeros ones …`. Pixel `(x, y)` has index `y * image_width + x`. For example, `32 3 7 3 55` on a 10×10 image marks pixels 32–34 and 42–44.
  - `shapes_json`: the circles and boxes drawn, with `counted`.
  - "No tumor" answers have `area_px` 0 and empty geometry.
  - Answers saved before masks existed have an empty `area_px` and their old shapes in `shapes_json`.
- To decode a mask in Python: `m = np.repeat(np.arange(len(runs)) % 2, runs).reshape(h, w)`. To put it back into the scan volume: `voxel (i, j, k) = (x, h - 1 - y, z_slice)`.
- `https://<your-domain>/admin/export.json`: all the raw data, including every brush point.

Participants opened outside Prolific get a `TEST_…` ID, so filter those rows out. To delete them before launch, run this in Railway's Postgres **Data** tab:

```sql
DELETE FROM responses    WHERE pid LIKE 'TEST\_%';
DELETE FROM participants WHERE pid LIKE 'TEST\_%';
```

## Behavior notes

- **Slice assignment.** Each participant gets one slice from each of `SCANS_PER_PARTICIPANT` scans. The server checks the database and hands out the least-covered slices first, so every slice of a scan gets one person before any slice gets a second. A slice counts as covered if someone saved an answer for it, or was assigned it less than `SLICE_RESERVATION_MINUTES` ago and may still be working on it. If someone abandons the study, their slice goes back into the pool after that time. Assignment runs under a database lock, so people starting at the same moment never get the same slice.
- Participants are only sent the one image they are assigned, not the rest of the scan.
- Each slice is saved as soon as the participant finishes it. A participant who refreshes resumes where they left off. Anyone who has already completed the study is blocked from doing it again.
- The completion redirect only works once every assigned slice is saved.
