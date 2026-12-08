# resumable-recorder

Recording an hour-long interview in a browser usually means keeping the
whole take in one tab's memory until the user presses stop, so a closed
laptop lid or a dropped connection loses all of it. resumable-recorder
saves the audio in short pieces on the device, uploads each piece while you
are still recording, and picks up where it left off after a closed tab, a
crash or a dropped connection.

A small FastAPI server stores the pieces, ignores repeats, refuses
conflicting data, and assembles the finished recording with ffmpeg. The
browser side is plain HTML, CSS and ES modules, with no npm packages and
no build step.

## The problem

The usual way to record audio in a browser is to collect everything
`MediaRecorder` produces in memory and upload one file when the user presses
stop. That works for a 30 second clip. For an hour-long interview or
lecture, it fails in ordinary ways:

- The laptop lid closes, the machine sleeps, and the tab is discarded.
- The Wi-Fi drops just as the 300 MB upload starts, or halfway through it.
- The browser crashes, or someone closes the wrong tab.

In each case the whole recording is gone, because it only ever existed in
the memory of one tab.

## The design

1. **Save locally first.** `MediaRecorder` runs with a timeslice (10 seconds
   by default), so it hands over a new piece every 10 seconds. Each piece is
   written to IndexedDB under (session id, index) before anything else
   happens. Once a piece is in IndexedDB it survives a closed tab or a
   browser restart.

2. **Upload while recording.** An upload queue sends pieces one at a time,
   in order, with `PUT /sessions/{id}/pieces/{n}`. Network errors and 5xx
   answers are retried with exponential backoff and jitter. A piece is
   removed from IndexedDB only after the server confirms it.

3. **Idempotent server.** Sending the same bytes for the same index again
   is a no-op (200). Repeats have to be harmless because an upload can
   succeed on the server while its answer is lost on the way back, and the
   client, unable to tell, sends it again. Different bytes for an index that
   already exists are refused (409), so nothing is silently overwritten.

4. **Resume on the next visit.** When the page loads it looks in IndexedDB
   for pieces that were never confirmed and for sessions that were stopped
   but not finished, and uploads them. A session that was cut off while
   recording is finished with the pieces that reached IndexedDB.

5. **Assemble on finish.** When every piece is uploaded the browser calls
   `POST /sessions/{id}/finish` with the number of pieces it recorded. The
   server checks that it has all of them (409 with the missing indexes if
   not), concatenates them in index order, and remuxes the result with
   `ffmpeg -c copy`.

The page shows the recording time, a level meter, the number of pieces
recorded, uploaded and still pending, and a clear "Safe to close" state
once everything is on the server and assembled.

### Why concatenating pieces works

The pieces from a timeslice are not separate files: `MediaRecorder`
produces one continuous stream and cuts it into chunks. Only the first
chunk holds the container header (for WebM, the EBML header and track
description; for MP4, the init segment). Every later chunk is the next run
of clusters or fragments of the same stream, and cannot be played or parsed
on its own.

That means the server does not need to understand the pieces. Writing them
back to back in index order rebuilds exactly the bytes the recorder
produced. That
stream plays, but it was written live, so it has no total duration and no
seek index: many players show the length as unknown, and seeking is slow or
does not work. `ffmpeg -i joined.webm -map 0 -c copy recording.webm`
rewrites the container with a proper duration and cues. It copies the audio
packets without re-encoding, so it is fast and lossless.

If ffmpeg is not installed or fails, the server keeps the plain
concatenation, so the take is never lost. The finish response says
`"remuxed": false` in that case.

### Sequence

```
 Browser               IndexedDB          Upload queue                Server
 (MediaRecorder)          |                    |                         |
    |                     |                    |                         |
    |-- piece 0 --------->| saved              |                         |
    |                     |------------------->|-- PUT /pieces/0 ------->|
    |                     |                    |<-- 201 stored ----------|
    |                     |<-- delete 0 -------|                         |
    |                     |                    |                         |
    |-- piece 1 --------->| saved              |                         |
    |                     |------------------->|-- PUT /pieces/1 --X     |  network drops
    |-- piece 2 --------->| saved              |   wait 1 s, 2 s, 4 s    |
    |                     |                    |-- PUT /pieces/1 ------->|  stored, but the
    |                     |                    |      X-- 201 -----------|  answer is lost
    |                     |                    |-- PUT /pieces/1 ------->|
    |                     |                    |<-- 200 duplicate -------|  no-op
    |                     |<-- delete 1 -------|                         |
    |                     |                    |                         |
 ~~~~~~~~~~~~~~~~ tab closed here; piece 2 is still in IndexedDB ~~~~~~~~~~~~~~~~
    |                     |                    |                         |
 next visit               |                    |                         |
    |-- resume() -------->| unsent: piece 2    |                         |
    |                     |------------------->|-- PUT /pieces/2 ------->|
    |                     |                    |<-- 201 stored ----------|
    |                     |<-- delete 2 -------|                         |
    |                     |                    |-- POST /finish (3) ---->|
    |                     |                    |                         |-- all of 0..2 here?
    |                     |                    |                         |-- concatenate 0, 1, 2
    |                     |                    |                         |-- ffmpeg -c copy
    |                     |                    |<-- 200 recording.webm --|
    |  "Safe to close"    |                    |                         |
```

## Browser support

- **MediaRecorder** is available in current Chrome, Edge, Firefox and Safari
  (14.1 and later). The page asks `MediaRecorder.isTypeSupported` for, in
  order: `audio/webm;codecs=opus`, `audio/webm`, `audio/mp4;codecs=mp4a.40.2`,
  `audio/mp4`, `audio/ogg;codecs=opus`, and falls back to the browser
  default. It then uses whatever the recorder reports in `recorder.mimeType`.
- **Chrome, Edge and Firefox** record WebM with Opus.
- **Safari records MP4 (AAC).** Each piece carries its real MIME type as
  `Content-Type`. The server stores the container per session, rejects a
  piece whose container does not match the session, and writes
  `recording.mp4` instead of `recording.webm` (remuxed with
  `-movflags +faststart`). The audio endpoint serves the right media type.
  Concatenation works for the same reason as with WebM: the first piece
  holds the init segment and the rest are fragments of the same stream.
- **IndexedDB** stores pieces as ArrayBuffers rather than Blobs, because some
  Safari versions have had trouble persisting Blobs. The page also asks for
  persistent storage (`navigator.storage.persist()`) so the browser is less
  likely to evict unsent pieces under storage pressure.
- **Microphone access needs a secure context.** `localhost` counts as
  secure; anywhere else, serve the page over HTTPS.
- **Mobile.** iOS and Android suspend background tabs and may stop the
  recorder when the screen locks. The page holds a screen wake lock while
  recording where supported, and flushes the current piece to IndexedDB
  when the tab is hidden, but a phone is still a less reliable recorder
  than a laptop.

## Quick start

You need Python 3.11 or later. ffmpeg is optional but recommended
(`brew install ffmpeg` or `apt install ffmpeg`).

```sh
python -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"

uvicorn resumable_recorder.app:app
```

Open <http://127.0.0.1:8000>, press Record, and allow the microphone.
Recordings are stored in `./recordings`.

To see the failure handling, stop the server while recording, wait a
little, then start it again: the status line switches to "Server not
reachable. Retrying.", the pending count grows, and everything uploads once
the server is back. You can also close the tab mid-recording and open the
page again.

The `resumable-recorder` command does the same as uvicorn and accepts flags:

```sh
resumable-recorder --port 8000 --data-dir ./recordings --max-piece-mb 25
```

### Configuration

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `--data-dir` | `RR_DATA_DIR` | `recordings` | Where sessions are stored, one directory each |
| `--max-piece-mb` | `RR_MAX_PIECE_MB` | `25` | Larger pieces get 413 |
| `--ffmpeg` | `RR_FFMPEG` | `ffmpeg` | ffmpeg executable; `off` turns remuxing off |
| `--no-remux` | | | Keep the plain concatenation |
| `--on-finish` | `RR_ON_FINISH` | none | Command to run after a recording is assembled |
| | `RR_HOOK_TIMEOUT` | `3600` | Seconds before the on-finish command is stopped |

You choose the piece length on the page (2 to 60 seconds), and each browser
remembers it. `?timeslice=N` in the URL sets it to N seconds. Shorter pieces
mean less audio at risk if the tab dies mid-piece, at the cost of more
requests.

### Pairing with a transcription tool

`--on-finish` runs a command after each recording is assembled. `{path}`
is replaced with the absolute path of the file and `{session}` with the
session id; without `{path}` the path is added as the last argument. The
command also gets `RR_RECORDING_PATH` and `RR_SESSION_ID` in its
environment. It runs without a shell, in the session directory, after the
finish response has been sent. Its output goes to `hook.log` in the session
directory, and its exit status shows up as `hook` in `GET /sessions/{id}`.

This project does not depend on any transcription tool. Here are two
examples:

```sh
# openai-whisper (pip install openai-whisper) reads WebM and MP4 through ffmpeg.
# The transcript lands next to the recording.
resumable-recorder --on-finish "whisper {path} --model base --output_format txt"

# whisper.cpp wants 16 kHz WAV, so use a small wrapper script.
resumable-recorder --on-finish "/path/to/transcribe.sh {path}"
```

```sh
#!/bin/sh
# transcribe.sh
set -e
ffmpeg -loglevel error -y -i "$1" -ar 16000 -ac 1 "$1.wav"
whisper-cli -m /path/to/ggml-base.en.bin -f "$1.wav" -otxt -of "$1"
```

## API

Error bodies look like
`{"detail": {"error": "<code>", "message": "<text>", ...}}`.
Session ids are 1 to 64 characters of letters, digits, `-` and `_`,
starting with a letter or digit. Anything else is a 400, which also rules
out path traversal (`..`, slashes, dots). The server also checks that the
resolved session directory sits directly inside the data directory.

### `PUT /sessions/{id}/pieces/{n}`

Stores piece `n` (0-based) of session `id`. The body is the raw piece. Send
the recorder's MIME type as `Content-Type`; a missing type or
`application/octet-stream` is treated as WebM. The first piece creates the
session.

| Status | When |
|---|---|
| 201 `stored` | New piece |
| 200 `duplicate` | The server already has these exact bytes for `n` |
| 400 `empty_piece`, `invalid_session_id` | Empty body, bad id |
| 409 `piece_conflict` | Different bytes already stored for `n` |
| 409 `container_mismatch` | For example an MP4 piece in a WebM session |
| 409 `session_finished` | New piece for a session that is already finished |
| 413 `piece_too_large` | Over the size limit |
| 415 `unsupported_media_type` | Not WebM, MP4 or Ogg |
| 422 | `n` is negative or too large |

```json
{"session_id": "a1b2", "index": 3, "size": 81234, "sha256": "...", "status": "stored"}
```

### `GET /sessions/{id}`

Returns what the server has for the session. `missing` lists gaps below the
highest index received, or below the expected count once a finish has been
attempted.

```json
{
  "session_id": "a1b2",
  "container": "webm",
  "media_type": "audio/webm",
  "created_at": 1794370000.0,
  "received": [0, 1, 2, 4],
  "missing": [3],
  "pieces": 4,
  "bytes": 324000,
  "expected": null,
  "finished": false,
  "recording": null,
  "remuxed": null,
  "hook": null
}
```

### `GET /sessions`

Returns the most recent sessions (`?limit=`, default 50), newest first, in
the same shape. The page uses this for its session list.

### `POST /sessions/{id}/finish`

The body is `{"expected_pieces": n}`. The server checks that pieces `0` to
`n-1` are all present and nothing beyond them, then assembles the recording.

- **409 `missing_pieces`** with `missing` (and `extra`, for indexes at or
  above `n`). Nothing is written. Upload the missing pieces and call
  finish again.
- **200** with the result. Calling finish again with the same `n` returns
  the same result, so a retried finish is safe. A different `n` after a
  successful finish is a 409.

```json
{
  "session_id": "a1b2",
  "pieces": 5,
  "file": "recording.webm",
  "bytes": 405120,
  "remuxed": true,
  "remux_error": null,
  "audio_url": "/sessions/a1b2/audio",
  "hook": "scheduled"
}
```

### `GET /sessions/{id}/audio`

Returns the assembled recording, with `Content-Type` `audio/webm`,
`audio/mp4` or `audio/ogg`. Add `?download=1` for
`Content-Disposition: attachment`. Returns 404 until the session is
finished.

### Storage layout

```
recordings/
  <session id>/
    meta.json           container, created time, finish state, hook result
    pieces/000000.part
    pieces/000001.part
    recording.webm      after finish
    hook.log            if --on-finish is set
```

A piece is written to a temporary file and hard-linked into place.
`os.link` fails if the target exists, so two uploads of the same index
racing each other cannot both win: the second is compared with the first
and becomes either a no-op or a 409.

## Example: a bad network

`examples/simulate_upload.py` uploads a 3 second recording through a
connection that drops 20% of requests and loses 20% of answers. It sends
pieces out of order with duplicates, tries a conflicting piece, finishes
too early, then completes the upload.

```sh
python examples/simulate_upload.py                       # in-process server
python examples/simulate_upload.py --url http://127.0.0.1:8000
```

```
1. Upload out of order, with duplicates, holding back piece 4: [3, 5, 0, 2, 1, 2, 5]
  PUT piece 3: request dropped before it reached the server; retry in 0.02 s
  PUT piece 3 -> 201 (stored)
  PUT piece 5: server answered 201, but the answer was lost; retry in 0.02 s
  PUT piece 5 -> 200 (already there, no-op)
  ...
2. Send different bytes for piece 0 (a client bug, or two recorders on one id)
  PUT piece 0 -> 409 piece_conflict: Piece 0 already exists with different bytes.
3. Finish too early
  POST finish -> 409, missing [4]
4. Upload piece 4, then finish
  PUT piece 4 -> 201 (stored)
  POST finish -> 200: recording.webm, 28552 bytes
  remuxed with ffmpeg: True
  Duration after remux: 3.028000 s (the piped original had none)
```

## Running the tests

```sh
pip install -e ".[dev]"
ruff check . && ruff format --check .
pytest
node --test tests/js/
```

- `pytest` covers the server: idempotent PUT, 409 on conflicting bytes,
  out-of-order pieces assembled in index order, a finish with gaps that
  lists the missing pieces, path traversal, the size limit, the on-finish hook, and the
  fallback when ffmpeg fails. One test builds a real WebM with ffmpeg the
  way a live recorder writes it (to a pipe, so it has no duration), cuts it
  at arbitrary byte offsets, uploads the pieces out of order and checks
  that the remuxed file has the right duration. It is skipped when ffmpeg
  is not installed.
- `node --test` covers the browser logic with a fake clock, an in-memory
  store and a scripted fetch: retry with backoff, dedupe, resume ordering,
  interrupted sessions, the pending-piece bookkeeping and the "safe to
  close" state. It needs Node 20 or later and no packages.

No test makes a network call. CI runs both suites on every push and pull
request (Python 3.11 and 3.12, Node 20).

## Project layout

```
src/resumable_recorder/
  app.py              routes and the static page
  storage.py          session directories, idempotent piece writes
  assemble.py         concatenation and the ffmpeg remux
  hooks.py            the on-finish command
  config.py, cli.py
  static/
    index.html, styles.css
    js/app.js           DOM wiring
    js/recorder.js      MediaRecorder and the level meter
    js/piece-store.js   IndexedDB
    js/upload-queue.js  uploads, retries, resume, finish
    js/tracker.js       counts and the "safe to close" state
    js/backoff.js, mime.js, level.js, format.js, ids.js
tests/                pytest
tests/js/             node --test
examples/simulate_upload.py
```

## Limits

- **The piece being recorded when the tab dies is lost.** Everything up to
  the last completed piece is safe. The page flushes the current piece when
  the tab is hidden, which helps when a laptop lid closes, but not with a
  crash. Use a shorter piece length if that matters.
- **No authentication.** Anyone who can reach the server can upload and
  download. Run it on localhost or behind your own auth.
- **One server process.** Piece writes are safe across processes, but the
  finish step uses an in-process lock. Run a single uvicorn worker.
- **Browser storage can be cleared.** Clearing site data, or the browser
  evicting storage despite the persistence request, removes unsent pieces.
- **Two tabs.** A tab will not resume a session that another tab of the
  same browser is still recording (it checks with the Web Locks API). Two
  tabs uploading the same leftover pieces is harmless, since the server
  ignores repeats.
- **Safari.** The MP4 path is handled on the server and covered by tests
  with MP4-typed pieces, but it has not yet been checked against a long
  real Safari recording.

## License

MIT. See [LICENSE](LICENSE).
