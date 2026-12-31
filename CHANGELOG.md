# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## v1.1.0

### Fixed

- A running timer could get stuck at 00:00 after the extension updated or the browser restarted. Timers now resume or finish correctly.
- Sessions were recorded far too long when the computer slept or the browser was closed mid-session. They are now recorded at their planned length, and the timer waits for you instead of auto-starting the next session.
- Saving settings added an empty "Interrupted" session to history and reset a running timer. Settings now save without touching history, and new durations apply from the next session.
- Notifications showed the old name "Tomato Cycle". They now say Po-My-Doro and tell you what starts next. Focused mode no longer sends a notification on every pause and resume.
- The week view showed the wrong year around New Year (for example "Week 53 2027" for January 1-3, 2027).
- Negative or out-of-range durations were accepted and could make the timer loop. Durations are now limited to sensible ranges.
- Switching between Normal and Focused mode during a session discarded that session. It is now saved, and you are asked to confirm first.
- A malformed backup file could break the Day view after import. Imported entries are now validated.

### Changed

- History is now kept for 365 days (previously 90).
- The Roboto font is bundled with the extension. The popup no longer loads it from Google Fonts, so the extension makes no network requests at all.
- Lower CPU and memory use: the popup no longer reads storage every second, and the audio player is only loaded while a sound plays.
- Settings, import and reset results are shown inside the popup instead of pop-up alerts.
- Import skips sessions older than 365 days and works out each session's length from its start and end times.
- Sessions shorter than one second are no longer recorded.
- In Focused mode the Settings tab no longer shows a Save button with nothing to save.
- Requires Chrome 116 or newer (needed for the audio player).
- Corrected descriptions on the info page and in the README.

### Removed

- Unused options.js.

## v1.0.0 — Initial Release

- Dual timer modes: Normal (classic Pomodoro cycle) and Focused (stopwatch-style)
- Audio notifications: clock ticking, pre-end warnings, and completion chimes
- Rich analytics: day, week, and month recap views with visual timelines
- Customizable durations for work, short break, and long break
- JSON export/import for data backup and device migration
- Offline-first: all data stored locally via `chrome.storage.local`
- Privacy-focused: no data collection or external transmission
