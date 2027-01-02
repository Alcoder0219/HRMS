# Face recognition attendance

An **additional** way to mark attendance: by face, from an employee's phone (with GPS geofencing) or from a kiosk fixed at a unit. It writes ordinary punches into the existing attendance records, so late marks, overtime, locked days, regularisation and reports work exactly as they do for biometric punches. The biometric (ADMS) path is untouched.

> **Status:** built and tested locally (unit, integration and browser tests, with the real models). **Not production-ready** until recognition, liveness, location and kiosk flows have been tried on real phones and a real kiosk at a unit (see [§8](#8-before-go-live)).

---

## 1. Where it lives

| | |
|---|---|
| Menu | **Attendance → Face Recognition** (`/attendance/face/:section`) |
| Kiosk page | `/face-kiosk` (public; the device authenticates, nobody signs in) |
| Unit location | **Organization → Units → Edit → Face Attendance Location Settings**, or the *Unit Location Configuration* tab |
| API | `/api/v1/attendance/face/*` (signed-in users), `/api/v1/face-kiosk/*` (kiosk devices) |

Sections and who sees them:

| Section | Who |
|---|---|
| Face Attendance, Employee Face Registration (own face) | anyone with attendance self-service (`attendance:create`) |
| Registration Approvals, Registered Employees, Kiosk Management, Failed Verification Logs, HR-assisted registration | HR / company admin (`attendance:approve` **and** `attendance:update`). Line managers do not handle biometric data. |
| Unit Location Configuration | as above, and editing needs `organization:update` |
| Face Attendance History | admins see their units; employees see their own |

Unit-wise access control applies everywhere: an HR user limited to some units only sees, registers, approves and audits employees and kiosks of those units.

## 2. How it works

```
phone / kiosk browser                      hrms-backend (Cloud Run, same service)
─────────────────────                      ──────────────────────────────────────
1. ask for a challenge  ───────────────▶   steps: CENTER, one turn to a random side (LEFT or RIGHT), CENTER
                                            stored single-use, expires in 90 s, bound to user or kiosk
2. camera: 7 JPEG frames, following
   the on-screen prompts (≈ 4.7 s)
   + GPS fix (phone only)  ─────────────▶  3. per frame: YuNet face detection (exactly one face);
                                               each CENTER step needs ≥ 1 usable frontal frame
                                            4. head-turn check: yaw must move ≥ 0.12 to the side asked
                                            5. passive anti-spoofing (MiniFASNet V2 + V1SE)
                                            6. same person throughout (embeddings ≥ 0.5)
                                            7. SFace 128-d embedding → compare with the approved,
                                               encrypted template
                                            8. geofence (Haversine): phone against the employee's
                                               units; kiosk/tablet against its own unit
                                            9. the employee's choice -- Check In only when no
                                               session is open, Check Out only when one is; any
                                               number of sessions a day (written atomically);
                                               phone and kiosk alike
                                           10. existing attendance pipeline (shift day, hold rules,
                                               recompute) — source FACE, device MOBILE/KIOSK
```

Frames are processed in memory and discarded. Nothing is sent to a third party.

### Engine

All open models, run on CPU inside the existing backend with `onnxruntime-web` (WebAssembly; works on the Alpine image, no GPU, no native build):

| Model | Job | Size |
|---|---|---|
| YuNet 2023mar (OpenCV Zoo) | face detection + 5 landmarks | 0.2 MB |
| SFace 2021dec (OpenCV Zoo) | face embedding (recognition) | 37 MB |
| MiniFASNet V2 / V1SE (Silent-Face) | passive anti-spoofing | 2 × 1.8 MB |

Measured locally: detection 66–120 ms/frame, embedding 67–85 ms, anti-spoofing ~7 ms; one 7-frame capture ≈ 1.1 s of server CPU (Cloud Run with 1 vCPU measured about 4× slower). The models load once per instance, when someone opens a face screen or starts a kiosk session (so a new instance is usually ready before the capture arrives), with one warm-up run of each model; they add ≈ 270 MB RSS. Inference is serialised per instance.

**Speed.** Detection is fixed at 640×640 by the YuNet model and is about 60% of the server time, so the number of frames matters most. See §8a for the measurements behind the current design.

Models are **not in git**. The Docker build downloads them from pinned URLs and verifies each SHA-256 (`scripts/fetchFaceModels.js`, list in `services/face/faceModels.js`). A wrong hash fails the build. Locally: `npm run face:models`.

### Liveness — what it does and does not stop

| Attack | Defence |
|---|---|
| Printed photo, photo on a phone screen | cannot turn its head; passive anti-spoofing |
| Pre-recorded video | the side to turn is random per attempt (a replay guesses right half the time, as it did with two turns in random order) and the challenge expires in 90 s; anti-spoofing on screen replay |
| Reusing a captured request | challenge is single-use and bound to the user/kiosk |
| Swapping faces mid-capture | opening and closing frames must be the same person |
| Two people in frame | refused (`MULTIPLE_FACES`) |

Verified in the browser test: a still photo in front of the camera was refused at registration and at the kiosk ("we could not see you turn your head…") and logged.

**Limits.** This is not a certified (ISO 30107-3) presentation-attack detector. A good 3D mask or a real-time deepfake injected as a virtual camera is outside what a browser can prevent. The thresholds were tuned on sample photos only; one genuine photo scored 0.65 on passive liveness against the 0.8 threshold, so real-device tuning is required.

### Location (phone)

- The unit must have face attendance **enabled** and a location picked on the map; otherwise attendance is refused (`UNIT_NOT_CONFIGURED`), never silently accepted.
- Eligible units: the employee's own unit plus any units assigned to their linked user account (`User.unitIds`). Enforced on the server.
- The fix must be fresh (≤ 120 s), precise (accuracy ≤ 100 m) and inside the unit radius (default 100 m, 20–5000 m).
- Fixes reporting an accuracy under 1 m, or a timestamp in the future, are refused as suspicious. Browsers do **not** expose mock-location flags, so a rooted phone with a spoofing app cannot be reliably detected; the kiosk is the stronger option where this matters.
- Location is read once per attempt. There is no background tracking.

### Kiosk

1. HR registers a kiosk (name + unit) under **Kiosk Management** and gets a one-time activation code (8 characters, 24 h, shown once).
2. On the device, open `/face-kiosk`, enter the device code and activation code. The device receives a 32-byte secret kept in its browser storage; the server stores only its hash.
3. Employees press **Check In** or **Check Out** and follow the prompts. Matching is 1:N across approved faces; the best match must beat the runner-up by a margin, and the employee must be authorised for the kiosk's unit (their own unit or an additional unit on their account). The punch is saved against the identified employee; the kiosk is only the device.
4. The device's GPS position must be within the unit's radius, checked exactly as for a phone (accuracy, freshness, plausibility). A kiosk without location cannot punch.
5. HR can edit (reassign to another unit), deactivate, reactivate, issue a new code (which logs the device out) or revoke permanently, and view each kiosk's activity.

**Shared unit tablet.** A normal Android tablet in Chrome is a kiosk: HR registers one per unit (or several), activates it with the one-time code, and every approved employee authorised for that unit uses it -- no employee signs in on it. The device credential:

- identifies the device and its unit only, and opens nothing but `/api/v1/face-kiosk/*` (no HRMS page or API accepts it);
- expires `FACE_KIOSK_SESSION_DAYS` (30) days after activation; the tablet warns in its last 7 days and Kiosk Management shows the date; HR renews it with **New activation code**;
- can be ended from the tablet (**Sign out this device**, confirmed by typing the device code), by deactivation, a new code, or revocation.

Opening `/face-kiosk` on a device signs out any HRMS user session in that browser, so a login left behind during setup cannot be reached from the shared tablet. Location permission is requested at activation, so the browser prompt never interrupts an employee's punch.

Kiosk endpoints are rate-limited per IP (60/min) and activation to 10 failures per 15 min.

### Several Check In / Check Out sessions a day

An employee may check in and out several times a day (09:00 IN, 11:00 OUT, 11:30 IN, 13:30 OUT, 14:00 IN, 18:00 OUT), on the phone or a tablet. Every punch is kept, in time order.

- **Sequence (server-enforced):** Check In only when no session is open; Check Out only when one is; never two IN or two OUT in a row; Check Out with no Check In is refused. Messages: "You have already checked in." / "You have already checked out." / "Please check in first." The write is guarded on the day's punch count, so double taps and concurrent requests record one punch; the 2-minute duplicate window and per-person gate still apply.
- **Duty time** = the sum of each Check Out minus its Check In (8h in the example); breaks between sessions are not counted. It is stored as the day's worked minutes, with the breaks taken as its break minutes.
- **Grading keeps the company policy.** Full day, half day, overtime and comp off use the existing bars and shift. The shift's scheduled break is treated as the policy says (`countBreakAsWorked`): where it counts as worked (the default, and production), a punched break up to the scheduled minutes is credited for grading only, so punching out for the scheduled lunch grades the day exactly as not punching it; only break time beyond the schedule counts against the day. Where the break is deducted, only the part not already taken as a punched break is deducted. Late comes from the first Check In, early going from the last Check Out.
- **An open session is never closed for the employee.** A day whose last punch is a Check In is a missing punch (`NO_CHECKOUT`), its completed sessions counted; HR corrects it through regularization or Edit Attendance as before.
- **Which days:** a day whose punches are all face punches, starting with a Check In. The latest punch decides: a Check Out (or no punch) allows Check In; a Check In allows Check Out. Face days recorded before Check In / Check Out existed took every punch after the first as OUT (IN, OUT, OUT, OUT); a run of OUTs ends its session at the last one, so those days grade exactly as before and the employee can Check In again. A day with a biometric, file or manual punch is graded first in / last out exactly as before and keeps the one-cycle rule (a Check In there would become the day's check-out, so it is refused). No stored data changes; no migration.
- **Night shifts** use the existing shift-day rule, so sessions after midnight stay on the day the shift began. Without a night shift, a session left open at midnight is not carried into the next day (the next day starts Not started).
- **Status** (`GET /attendance/face/me` → `today`): `state` NOT_STARTED / CHECKED_IN / CHECKED_OUT, `sessions`, `completedSessions`, `workedMinutes`, `breakMinutes`, `openSince`, and `refusals` (the code each button would be refused with). The phone shows it under **Today**, with the running total while checked in; a punch result carries the same `today`.

## 3. Registration and approval

- **Self:** the employee enters their own Employee ID (must match the linked record), accepts the consent text and completes the capture. Accounts without a linked, working (probation/active/notice) employee cannot register.
- **HR-assisted:** HR picks the employee, confirms consent was given, and captures.
- Every registration starts as **Pending approval**. HR sees a small review photo (encrypted, deleted on approval or rejection) and can approve, reject, suspend, reactivate, request re-registration or delete. Nobody can approve a registration they enrolled themselves.
- A face already registered to another employee is refused (`DUPLICATE_FACE`).

## 4. Privacy and data

| Data | Stored | Lifetime |
|---|---|---|
| Face template (up to 4 embeddings, numbers only) | AES-256-GCM encrypted, `faceprofiles.template`, excluded from queries by default | until HR deletes the registration |
| Review photo (one small JPEG) | encrypted, `faceprofiles.reviewPhoto` | deleted on approval/rejection |
| Camera frames | never stored | request only |
| Punch verification metadata (scores, unit, kiosk, distance) | on the attendance punch | as attendance |
| Failed attempts (reason, scores, no image, no template) | `faceattempts` | TTL, 180 days |
| Consent (time, version, IP) | on the profile, with a change history | with the profile |

Deleting a registration removes the template from the live database immediately; it remains in database backups until they expire. The consent text (`frontend/src/utils/faceCapture.js`) should be reviewed against the Tanzania Personal Data Protection Act 2022 before go-live.

Recommended follow-up: a scheduled purge of registrations belonging to employees who have left (not built yet).

## 5. Configuration

Only `FACE_TEMPLATE_KEY` is required. **In production the module reports "unavailable" (HTTP 503) until it is set**, so deploying the code alone turns nothing on.

```bash
# generate once; store in Secret Manager; never change it (templates become unreadable)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # 44 characters
# or
openssl rand -hex 32                                                           # 64 characters
```

The key must be exactly 32 random bytes, written as base64 or hex. Anything else (a passphrase, a different length) is refused: the module reports unavailable (503 `FACE_UNAVAILABLE`) and the log says `Face template key is invalid`, with the length found and never the value.

**Troubleshooting a failed registration.** Every failure is listed under *Failed Verification Logs*. An unexpected one reads `Unexpected error (stage: …)`, and the backend log has a matching `Face registration failed unexpectedly` line with the stage and request ID. If the liveness score is filled in, detection, liveness and the models all worked, and the fault came after them.

Optional tuning (defaults shown), documented in `backend/.env.example`:

| Variable | Default | Meaning |
|---|---|---|
| `FACE_ATTENDANCE_ENABLED` | `true` | master switch |
| `FACE_MATCH_THRESHOLD` | `0.42` | SFace cosine similarity to accept (measured: same person 0.66–0.97, different ≤ 0.27) |
| `FACE_KIOSK_MATCH_MARGIN` | `0.06` | kiosk best vs runner-up |
| `FACE_LIVENESS_THRESHOLD` | `0.8` | average anti-spoofing score |
| `FACE_DETECTION_THRESHOLD` | `0.75` | YuNet score |
| `FACE_MIN_YAW_DELTA` | `0.12` | required head turn |
| `FACE_MIN_FACE_PIXELS` | `90` | minimum face width |
| `FACE_MAX_GPS_ACCURACY_METRES` | `100` | |
| `FACE_MAX_LOCATION_AGE_SECONDS` | `120` | |
| `FACE_DUPLICATE_WINDOW_MINUTES` | `2` | ignore repeat punches |
| `FACE_CHALLENGE_TTL_SECONDS` | `90` | |
| `FACE_FAILED_LOG_RETENTION_DAYS` | `180` | |
| `FACE_CAPTURE_RATE_LIMIT_PER_MINUTE` | `30` | per IP |
| `FACE_KIOSK_RATE_LIMIT_PER_MINUTE` | `60` | per IP |
| `FACE_KIOSK_SESSION_DAYS` | `30` | a kiosk / shared tablet must be re-activated after this |

## 6. Deployment (each step needs approval)

1. **Secret:** create `FACE_TEMPLATE_KEY` in Secret Manager and expose it to `hrms-backend` (`--update-secrets`, which merges; do not use `--set-env-vars`).
2. **Indexes:** production has `autoIndex` off. Run once against production: `npm run migrate:face-attendance` (creates indexes on the four new collections with `createIndexes`; changes no existing data).
3. **Build:** the normal backend Cloud Build. The Docker `deps` stage downloads and verifies the models and prunes unused ONNX Runtime files (dist 141 MB → 15 MB). The Docker build has not been run locally (no Docker on the dev machine); watch the first build.
4. **Memory:** the service runs with 1 GiB. Face models add ≈ 270 MB once loaded. This should fit alongside normal load, but watch memory after go-live, especially during payroll exports; raise to 2 GiB if needed.
5. **CORS:** the new `X-Face-Kiosk` header is already allowed in `config/cors.js`. No DNS, load balancer or SSL change is needed; the kiosk page is served from the same frontend URL.
6. **Units:** enable face attendance and pick the location for each unit that will use it.

Rollback: set `FACE_ATTENDANCE_ENABLED=false`. Existing attendance is unaffected either way.

## 7. Database changes

All additive:

- `units`: `faceAttendanceEnabled`, `faceLocationName`, `faceLatitude`, `faceLongitude`, `faceRadiusMetres` (absent = disabled).
- `attendances.punches[]`: optional `face` block; new source `FACE`.
- New collections: `faceprofiles`, `facekiosks`, `facechallenges` (TTL), `faceattempts` (TTL on failures).

No transactions are used (consistent with the rest of the app). Double-punch races are prevented by an atomic per-profile slot and single-use challenges.

## 8a. Verification speed (January 2027)

Measured from production attempt logs (read-only) before the change: challenge → frames received 11.5–12.2 s (8.2 s of guided capture, the rest upload), then 8.2–8.6 s of server processing on a warm instance and 15 s on a cold one (model load). Total 15–27 s per punch, after the GPS fix, which was read first. Three of seven mobile attempts failed the second head turn ("could not see you turn your head to the right"), and four registrations failed `NOT_FRONTAL` -- under the old rule, one frame of four turned past the limit was enough.

Changes, with no threshold or model changed:

| | Before | After |
|---|---|---|
| Challenge | look, turn both ways (random order), look | look, one turn to a random side, look back |
| Frames / payload | 10 / ≈ 520 KB | 7 / ≈ 375 KB |
| Guided capture | 8.2 s | 4.7 s |
| Server CPU per capture (local) | 1.64 s | 1.14 s (−30%) |
| GPS | read before the capture | read during it when location is already allowed (before it otherwise, so the permission dialog cannot cover the camera) |
| Model load | on the first capture | when the face screen opens, plus a warm-up run |
| CENTER frames | every one must be frontal | at least one per CENTER step; the others are left out of recognition |

A failed head turn now logs how far the head did turn (`scores.turn`, same units as `FACE_MIN_YAW_DELTA`), so that threshold can be judged from real attempts.

**Cloud Run.** The service runs with `--cpu=1 --memory=1Gi --min-instances=0 --concurrency=80`. Inference is single-threaded WebAssembly, so more vCPUs do not speed up one capture, but concurrency 80 with serialised inference queues punches at shift change. Options, each needing approval: `--min-instances=1` (no cold start or model load on a punch; costs an always-on instance), `--cpu-boost` (faster cold starts), and a lower concurrency for this service. Check CPU and memory use under Cloud Run → hrms-backend → Metrics (Container CPU / memory utilisation, request latency) before choosing.

## 8. Before go-live

- [ ] Register 5–10 staff on their own phones (Android and iPhone, different lighting); check approval flow.
- [ ] Mobile punch inside, at the edge of and outside the radius; poor GPS indoors.
- [ ] Kiosk at one unit for a week: false rejections, false matches, time per punch.
- [ ] Spoof attempts: printed photo, photo and video on a phone, second person in frame.
- [ ] Adjust `FACE_LIVENESS_THRESHOLD` / `FACE_MATCH_THRESHOLD` from the failed-log scores.
- [ ] Confirm the MiniFASNet weights licence (upstream Silent-Face is Apache-2.0; the redistributed ONNX files are listed as unverified).
- [ ] Legal review of the consent text.

## 9. Tests

- `backend/tests/faceAttendance.test.js` — 37 HTTP integration tests (engine mocked): registration rules, approvals, geofence, unit eligibility, IN/OUT, duplicates, locked days, challenge replay, kiosk lifecycle and 1:N matching, unit-scoped access, logs with no biometric data.
- `backend/tests/faceMultiSession.test.js` — several sessions a day: duty time, break exclusion, grading against the existing bars, open sessions, night shifts, the sequence rule, older face days (IN, OUT, OUT, OUT) allowing Check In again, and biometric / mixed days graded exactly as before.
- `backend/tests/faceEngine.test.js` — geometry, encryption and tamper detection, and a real-model smoke test (skipped when models are absent).
- `frontend/tests/faceCapture.test.js` — capture timing and user-facing messages.
