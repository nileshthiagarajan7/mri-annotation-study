# MRI Tumor Annotation Study

A Prolific-ready web app. Participants scroll through MRI slices, mark tumors with a brush, circle or box tool, rate their confidence, and are sent back to Prolific. Every mark is stored in image-pixel coordinates (x, y) and a slice index (z).

## Run locally

```bash
npm install
npm run demo-scans          # two fake scans so you can try it
npm start                   # http://localhost:3000
```

Without `DATABASE_URL` set, data is saved to `data/local-db.json`.

## Tests

```bash
npm test                                             # file store only
TEST_DATABASE_URL=postgres://... npm test            # also runs every test against Postgres
```

To run Postgres locally: `docker run --rm -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16`, then use `TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres`. **Never point `TEST_DATABASE_URL` at the real study database: the tests wipe it.**

GitHub Actions runs both on every push and pull request.

## Adding real scans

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
   | `SCANS_PER_PARTICIPANT` | e.g. `5` |

5. Under **Settings**, then **Networking**, choose **Generate Domain**.
6. Check `https://<your-domain>/healthz`. It should return `ok`.

## Prolific setup

- **Study URL:** `https://<your-domain>/`. Turn on "URL parameters" so Prolific appends `PROLIFIC_PID`, `STUDY_ID` and `SESSION_ID`.
- **Completion:** choose "redirect" and use the same code you set in `PROLIFIC_COMPLETION_CODE`.
- **Devices:** restrict to desktop. Drawing works on tablets but is less precise.
- Run a soft launch with about 5 participants and check the export before the full launch.

## Getting the data

Exports need basic auth. The username can be anything, and the password is `ADMIN_PASSWORD`.

- `https://<your-domain>/admin/export.csv`: one row per mark, with `z_slice`, `centroid_x` and `centroid_y`, the bounding box, and the full geometry as JSON. Scans marked "no tumor" get one row with empty geometry.
- `https://<your-domain>/admin/export.json`: all the raw data, including every brush point.

Participants opened outside Prolific get a `TEST_…` ID, so filter those rows out.

## Behavior notes

- Scans are assigned to keep coverage balanced. Each participant gets the `SCANS_PER_PARTICIPANT` scans that the fewest people have seen so far, in random order.
- Each scan is saved as soon as the participant finishes it. A participant who refreshes resumes where they left off. Anyone who has already completed the study is blocked from doing it again.
- The completion redirect only works once every assigned scan is saved.
