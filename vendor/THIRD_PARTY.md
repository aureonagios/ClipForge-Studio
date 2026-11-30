# Third-party notices

ClipForge Studio itself is MIT licensed (see `../LICENSE`). It builds on the
following projects, each under its own licence.

---

## DigiClip-CLI — MIT

- Project: <https://github.com/n1zi/DigiClip-CLI>
- Revision: `4ef0a8ca006bb157fae35378a1191ad2ee84d769`
- Vendored at: `vendor/digiclip-cli/`
- Licence text: `vendor/digiclip-cli/LICENSE`

> Copyright (c) the DigiClip contributors
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in
> all copies or substantial portions of the Software.

---

## DigiClip (desktop app) — MIT

- Project: <https://github.com/n1zi/DigiClip>
- Revision: `cf1300de759341a95dc7ca73ff7ef44444483862`
- Vendored at: `vendor/digiclip-web/`
- Licence text: `vendor/digiclip-web/LICENSE`

Same MIT terms as above, © the DigiClip contributors.

> Note: a few binary assets inside these trees (the YuNet model, the caption
> fonts, the Windows whisper binary, the Tauri icons) are not committed —
> run `./vendor/unpack.sh --full` to fetch them from the pinned revisions.

---

## n8n — Sustainable Use License

- Project: <https://github.com/n8n-io/n8n>
- Revision consulted: `7ff9ac9237f3285adf0549e5637cd627462f7f09`
- **Not redistributed.** ClipForge only calls the public REST API and a
  production webhook; n8n is run from its official container image.
- Licence: <https://github.com/n8n-io/n8n/blob/master/LICENSE.md>

The Sustainable Use License permits internal and commercial use, but not
reselling the software itself and not distributing a hosted version of it.
Running n8n alongside ClipForge is fine; shipping n8n's source inside this
repository is not, which is why it is not vendored.

---

## Postiz — AGPL-3.0

- Project: <https://github.com/gitroomhq/postiz-app>
- Revision consulted: `2e628a9227ff42eb55306aded7281c83f65cd28e`
- **Not redistributed.** Postiz is run from its official container image and
  ClipForge calls its public API.
- Licence: <https://github.com/gitroomhq/postiz-app/blob/main/LICENSE>

Postiz is licensed under the GNU Affero General Public License v3.0. ClipForge
uses it over HTTP as a separate service, which is ordinary use of an
AGPL-licensed program and does not place AGPL obligations on this repository.

---

## Runtime dependencies of this project

| Dependency | Licence |
|---|---|
| express | MIT |
| zod | MIT |
| react, react-dom | MIT |
| vite | MIT |
| electron | MIT |
| @capacitor/cli, @capacitor/core, @capacitor/android | MIT |
| electron-builder | MIT |
| ffmpeg / ffprobe | LGPL-2.1+ / GPL-2+ (built separately, invoked as a binary) |
| yt-dlp | Unlicense |
