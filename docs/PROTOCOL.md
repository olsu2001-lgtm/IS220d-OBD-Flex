# Verified protocol profile

This document records the production Toyota Read Data boundary for the 2008
Lexus IS220d / XE20 / 2AD-FHV European profile.

## ECU and bus

| Item | Value |
|---|---|
| Bus | ISO 15765-4 CAN, 11-bit, 500 kbit/s |
| ELM protocol | 6 |
| Engine request header | `7E0` |
| Engine response header | `7E8` |
| Profile | `is220d-xe20-2ad-fhv-readonly-v1` |

## Toyota production allowlist

| Purpose | Formatted request | Exact raw single frame | Required response prefix |
|---|---|---|---|
| DPNR pressure and regeneration states | `217E` | `02217E0000000000` | `617E` |
| DPNR inlet and outlet temperatures | `217F` | `02217F0000000000` | `617F` |
| EGR position | `212C` | `02212C0000000000` | `612C` |

The executable source of truth is `src/is220d-profile.js`. These are the
normal production live-data requests.

`2193` (fuel temperature), `2196` (rail pressure) and `21AF` (injection
timing) remain Techstream-derived screening candidates outside normal live
polling. The `219C` injection-feedback candidate is field-disabled: it returned
`NO DATA` in three repeatable runs on calibration `35360000`. Flex must reject
`219C` before transport until an independently captured Techstream Data List
transaction verifies the correct request and response layout for this vehicle.

## Current conversions

- DPNR differential pressure: `raw16 * 0.0039 - 5 kPa`
- DPNR inlet and outlet temperatures: `raw16 * 0.625 °C`
- EGR position: `raw8 * 100 / 255 %`

Derived values are published only after response identity, payload completeness
and plausible-range checks succeed. Raw `217E`, `217F` and `212C` responses are
retained in the driving-log schema for independent review.

## Evidence states

| State | Meaning | Production use |
|---|---|---|
| `vehicle-verified` | Confirmed against the target vehicle/evidence set | Allowed |
| `techstream-derived` | Derived from Techstream definitions, pending vehicle confirmation | Label and validate first |
| `research-candidate` | Hypothesis or unexplained traffic | Raw research only |

No evidence state permits a write operation.

## Engine and ECT

This separate, explicitly selected IS220d validation recorder is labelled
`techstream-derived`. It owns the ASCII ELM command queue for the recording.
It does not modify the ordinary production scheduler, component diagnostics,
passive trace importer or terminal permissions. Quicklynks binary transport,
demo transport, other vehicles and unconnected ECUs are rejected.

The engine must respond to `0904` from `7E8` with `49 04 01` and the 16-byte
calibration field for `35360000`. The request header is `7E0`, protocol 6.
Responses require an intact ISO-TP sequence, ECU header, service and ID, exact
payload size and a plausible value. Setup and cleanup only change adapter settings.
A positive read from a different ECU cannot supply a missing value.

The byte positions follow EU Engine_P4.ddb table 10, the ECM A8 01 masks and
Techstream data list definitions. DDB rows and offsets start at zero. Values use
big-endian words after the service and ID. T means truncation toward zero. The
10-byte DD mask skips byte 2. In the compact 9-byte form, throttle is at 2 and
SCV is at 4–5. DF is always 22 bytes. The ranges are parser limits.

| Data List field | DDB row | Group | Full offset | Conversion | Range |
|---|---:|---|---|---|---|
| Engine Speed | 37 | 210C | 0–1 | T(word / 4) | 0–8000 rpm |
| Accel Position | 504 | 21DD | 1 | T(byte × 625 / 16) / 100 | 0–100 % |
| Fuel Press | 62 | 2123 | 0–1 | word × 10 | 0–250000 kPa |
| Target Common Rail Pressure | 552 | 21DF | 2–3 | word × 10 | 0–250000 kPa |
| Target Pump SCV Current | 508 | 21DD | 5–6 | T(word × 5 / 4) / 10 | 0–4000 mA |
| MAP | 36 | 210B | 0 | T(byte × 64 / 51) | 1–320 kPa |
| Target Booster Pressure | 563 | 21DF | 20–21 | T(word × 125 / 64) / 100 | 0–320 kPa |
| Actual Throttle Position | 506 | 21DD | 3 | signed byte | −5–105 % |
| MAF | 42 | 2110 | 0–1 | word / 100 | 0–655.35 g/s |

The six requests are sequential. A negative response with reason 11, 12 or
31 (hex), or explicit NO DATA, permits an equivalent standard read for engine
speed (010C), actual fuel pressure (0123), MAP (010B, direct kPa) or MAF (0110).
That fallback lasts for this recording only. The DD and DF values have no
substitutes. Unknown, incomplete or invalid data leaves an empty field.
A normal stop finishes the current round. Connection failure ends it immediately.
Three rounds with zero readings end the capture. The first round, periodic
checkpoints and the final record are saved locally. If local persistence fails,
use the direct CSV action before starting another run.

One UTF-8 CSV contains a header, measurement rows and timestamped marker rows.
It uses a BOM, semicolon delimiter and decimal comma. UTC and elapsed time mark
the start of each cycle. The cycle duration and per-command receive offsets are
in milliseconds. Raw responses include any failed attempts. Series are plotted
at their individual response times. Markers contain no measurements. CSV export
keeps rejected responses for diagnosis and never copies a previous cycle's data.

Validation covered all nine conversions in 50 archived samples with replayed
payloads in reconstructed ELM frames. It did not capture live ECU replies to
these six requests. Confirm the direct reads on the target vehicle by checking
the raw headers, response lengths and full-row count, then comparing stationary
values with a matching Techstream Data List capture. Keep this recorder out of
production polling until that validation has been reviewed.
