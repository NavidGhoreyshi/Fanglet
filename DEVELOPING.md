# Develop a Blood extension with Fanglet

Use Fanglet to make a Chromium Manifest V3 extension from Blood source. Run `python3 -B /absolute/path/to/fanglet.py` to use the CLI from its source tree.

## Build your first popup

Use a local Linux machine with Python 3.9+ (standard library), `blood` on PATH with **0.0.24 already installed**, Wasm-capable Clang and `wasm-ld`. See [Requirements](README.md#requirements) for tool paths and the tested environment. Use extension-capable Chromium to load the popup. Keep the script beside `framework/`, `starters/`, `LICENSE` and `THIRD_PARTY_NOTICES.txt`. The license and notices travel with every generated extension. Building needs neither Node nor a browser.

Start in the directory containing `fanglet.py`. Run the shell blocks in order in one POSIX shell. `mktemp` gives you a fresh workspace. Save the printed path if you want to return later.

```sh
cli="$PWD/fanglet.py"
fixtures="$PWD/tests/isolated/fixtures"
python3 -B "$cli" --version
python3 -B "$cli" doctor
work=$(mktemp -d)
printf 'Workspace %s\n' "$work"
cd "$work"
python3 -B "$cli" new note --mode resident --name 'Quick Note'
cd note
python3 -B "$cli" check
python3 -B "$cli" build
python3 -B "$cli" verify
```

Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the printed `note/fanglet-out/` directory. Pin **Quick Note** and open it. Type `tea` in **Draft** to see `Preview: tea`. Click **Clear**. Enter another word, close the popup and reopen it. The draft starts empty each time.

Edit the heading in `app.blood`, repeat `check` and `build`, then click **Reload** on the extension card. Keep this project in its own directory. `fanglet-out/` and `fanglet-out.zip` are disposable local build results. Edit the inputs only. The remaining recipes use small synthetic files from the source tree. Your own project has no dependency on those fixtures.

## Choose how state lives

| `mode` | Blood contract | Lifetime and options |
|---|---|---|
| `integer` | [Tally](starters/tally.blood) uses `view(i32)` and `update(i32, i32) -> i32` | Starts at zero. Optional storage. No worker or JSON input. |
| `snapshot` | [Note](starters/note.blood) defines JSON-serializable `State`, `initial`, `view` and `update` | State crosses the Wasm boundary as JSON. Optional full or single-field storage, worker and data. |
| `resident` | Same functions with owned `State` kept in one Wasm instance per popup | Session only. No storage or persistent field. Optional worker and data. `State` itself needs no JSON derive. |
| `site` | [Resolver](tests/isolated/fixtures/site/app.blood) plus a JavaScript content adapter | Runs on one declared HTTPS host. Optional status action. No popup model or worker. |

`new` defaults to `integer`. Use `--mode snapshot` or `--mode resident` for a note. All three popup modes start with zero permissions. The two structured modes share the [event and control API](framework/structured.blood). In `namespace popup`, `initial(data: str) -> State` receives bundled JSON text or an empty string. `view(state: State) needs { Host }` emits the screen. Give controls unique stable action numbers so focus survives a render. `update(mut state: State, event: Event)` handles `Click`, `Input` and `Check`. To move the note to durable storage, change `mode` to `snapshot` and add `"storage": true`. Rebuild and reload. Without storage, both structured modes reset on close.

### Save one field

```sh
cd "$work"
mkdir library
cp "$fixtures/library.blood" library/app.blood
cp "$fixtures/library.json" "$fixtures/custom.css" library/
cat > library/fanglet.json <<'JSON'
{
  "schema": 1, "mode": "snapshot", "name": "Library", "version": "0.1.0",
  "data": "library.json", "style": "custom.css",
  "storage": true, "persist_field": "query"
}
JSON
python3 -B "$cli" build library
```

Load `library/fanglet-out/`. Type `bear` and select **Short titles only**. Reopen the popup. The filter remains and the checkbox resets. The host merges `chrome.storage.local.query` into the fresh initial state. Use the field's JSON name. The popup checks its presence at startup. Omitting `persist_field` with storage enabled saves the entire model under `state`. Failed writes keep the last saved state. Concurrent windows can overwrite one another. There is no migration of incompatible stored values. Keep large numeric IDs as strings when passing through JavaScript JSON.

### Add a worker and page access

```sh
cd "$work"
mkdir bridge
cp "$fixtures/bridge.blood" bridge/app.blood
cat > bridge/fanglet.json <<'JSON'
{
  "schema": 1, "mode": "resident", "name": "Bridge", "version": "0.1.0",
  "worker": true, "matches": ["https://example.org/*"]
}
JSON
python3 -B "$cli" build bridge
```

In [Bridge](tests/isolated/fixtures/bridge.blood), **Check worker** sends a typed request to `handle(request: Request, page: Option<Page>) -> Reply` with `.None`. **Read page** requests the active top frame's title, language and heading count in the same window. `receive(mut state: State, response: Response)` handles success and failure. Use JSON-derived `Request` and `Reply`, each bounded to 65,536 UTF-16 units of JSON. Workers restart. Send all required inputs each time. Treat page data as untrusted and avoid saving it.

Omit `matches` to keep the worker and remove page access. Each match grants ongoing content script access across paths and ports on that exact host, subject to browser controls. Use distinct lowercase ASCII DNS names with `https://` and `/*`. Wildcard hosts, punycode, IPs and explicit ports are rejected. Reload the extension **and the tab** after changes. An unmatched, inactive or unavailable tab yields **Page unavailable**. A disconnected worker or invalid reply can yield **Worker unavailable**. The browser tests fulfill page requests locally.

### Build a site adapter

```sh
cd "$work"
cp -R "$fixtures/site" adapter
cat > adapter/fanglet.json <<'JSON'
{
  "schema": 1, "mode": "site", "name": "Item links",
  "matches": ["https://example.org/*"]
}
JSON
python3 -B "$cli" check adapter
python3 -B "$cli" build adapter
python3 -B "$cli" verify adapter
```

A site project is manual because it needs an explicit host and trusted DOM code. In `namespace site`, `destination(path: str) -> str` returns a link or an empty string. The adapter in `content.js` calls it on the page. This fixture recognizes `data-item-path="/item/7"` and adds an **Open in tools** link. Ordinary pages without that attribute show no link. Keep `status.html` and `status.js` together or omit both to remove the toolbar action. Review page-derived inputs, destination origins and JavaScript yourself. `check` compiles Blood and assembles assets. It cannot validate DOM behavior or JavaScript semantics.

## Project and command reference

Use UTF-8 `fanglet.json` with unique keys beside `app.blood`. Unknown settings fail. No parent-directory search, inherited project, arbitrary output paths or permission overrides. Run one writer at a time with trusted tools and local projects. Offline compiler settings prevent automatic setup. They provide no OS sandbox.

- Required everywhere are integer `schema` 1, a `mode` above and a printable `name` up to 75 UTF-16 units. Popup `version` is required. Site projects accept only the three common keys and `matches` with exactly one pattern. They use the site builder's fixed manifest version string `0.1.4`.
- Popup `storage` and `worker` default to `false`. `matches` defaults to `[]` and requires a worker when nonempty. `persist_field` requires snapshot storage. `style` replaces the popup CSS. `data` supplies structured JSON. Use relative `.css` and `.json` files inside the project, outside generated output. Avoid symlinks and `..`. Use a letter followed by letters, digits, `_` or `-` for the JSON stem. `manifest.json`, `blood-build.json` and the project config are reserved.
- The source CLI reports revision `dev-1` and accepts configuration schema 1. The compiler is pinned separately in [package.template](framework/package.template). The popup's Chromium version has one to four decimal components from 0 to 65535 without leading zeros, at least one positive. It never selects a compiler or framework. Configuration migration is manual.

| Command after `python3 -B "$cli"` | What it does |
|---|---|
| `--help`, `--version` | Show commands or the source CLI revision and schema. |
| `doctor` | Compile and link an independent starter with the package pin and object cache disabled. |
| `new DIR [--mode MODE] [--name NAME]` | Create a fresh popup directory under an existing parent. |
| `check [DIR]` | Run the actual check, lint, release compile, link and pair verification in temporary storage. Ignores old outputs. |
| `build [DIR]` | Check the previous pair if present, rebuild through the framework and verify both outputs. |
| `verify [DIR]` | Validate settings, referenced data and stylesheet paths, and JSON syntax. Check existing files against the recorded hashes and sibling ZIP without compiling. |

**What `verify` proves.** The two outputs agree with their integrity record. It does not compare the manifest or compiled code with your current settings or sources, or establish authorship. For example, after changing `resident` to `snapshot`, the previous pair can still pass. Run `build` and reload to apply edits.

`[DIR]` defaults to the current directory. Exit codes are 0 for success, 1 for project, tool or output errors and 2 for command usage. For a failed `doctor`, check the installed pin, PATH and any conflicting `BLOOD_TOOLCHAIN`. The shell default can differ. Set `BLOOD_CC` and `BLOOD_WASM_LD` to absolute executable paths if needed. For `app.blood:line:column`, edit your source. For a runtime symbol error, check `mode` and `worker` against the selected API. For damaged or incomplete outputs, preserve needed edits, move both outputs aside and rebuild. A clean `check` alone never replaces what Chromium loaded.

For automated verification, follow [the isolated suite setup](tests/isolated/README.md).
