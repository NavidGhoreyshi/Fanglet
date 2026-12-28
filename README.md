# Fanglet

Write Chromium MV3 popup extensions in Blood, compiled to Wasm.

> Linux x86-64 only · Blood 0.0.24 · Chromium MV3 only

![Note reopened with “Pick up coffee beans” in both the draft field and preview](docs/note.png)

*Note after closing and reopening the popup. With local storage enabled, the draft survives.*

## Requirements

Use a Haswell or Zen class CPU or newer, glibc 2.27+, Python 3.9+ (prefer a
maintained version), Wasm-capable Clang 16+ and matching LLD. To try the
popup, you’ll need Chromium with unpacked extension support.

On Ubuntu 26.04, start in an empty directory. Install the build tools and download the pinned [Blood](https://github.com/anomalyco/blood/tree/v0.0.24) installer.

```sh
sudo apt install git curl python3 clang-21 lld-21
curl -fsSL https://raw.githubusercontent.com/anomalyco/blood/v0.0.24/tools/install/install.sh -o install.sh
```

Review `install.sh` before running it. If you already use Blood, add `--no-default` to keep your current default.

```sh
sh install.sh --version 0.0.24
export PATH="$HOME/.blood/bin:/usr/lib/llvm-21/bin:$PATH"
```

## Quickstart

Clone the repository and build the counter in the same shell.

```sh
git clone https://github.com/NavidGhoreyshi/Fanglet.git
cd Fanglet
python3 -B fanglet.py doctor
python3 -B fanglet.py new tally --name Tally
python3 -B fanglet.py build tally
```

Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**
and select `tally/fanglet-out/`. Open **Tally** and click **Add** to see `Total: 1`.

To try the [Note starter](starters/note.blood), create a snapshot popup.

```sh
python3 -B fanglet.py new note --mode snapshot --name Note
```

In `note/fanglet.json`, add `"storage": true,` just above the `"version"` line.
The starter requests no permissions until you opt in.

```sh
python3 -B fanglet.py build note
```

Load `note/fanglet-out/` the same way. Type a draft, close the popup and reopen it.

## How it works

- Blood’s [`view` and `update`](starters/tally.blood) describe the controls and handle events.
- Fanglet compiles the popup to Wasm and generates the MV3 manifest. A JavaScript host renders the controls and calls browser APIs.
- Each build writes an unpacked directory and a local ZIP, then checks their integrity. Run `python3 -B fanglet.py verify tally` to check them again.

## Limits

The built-in controls cover simple popups. After edits, rebuild and reload the
extension manually. Tally is about **24 KB** zipped and Note about **54 KB**.
License text and Wasm account for most of each ZIP.

## What I learned

- Closing a popup destroys its Wasm instance. I had to choose which state to save and restore.
- Giving each control a stable ID kept the cursor in the right field while the preview updated.
- A successful compile told me little about the manifest. I learned to test permission grants and load the extension in Chromium.

[Developer guide](DEVELOPING.md) · [Tests](tests/isolated/README.md) · [Security](SECURITY.md)

Every build includes the [MIT license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.txt).
If you share a substantial part of a starter’s source, include the MIT license too.
