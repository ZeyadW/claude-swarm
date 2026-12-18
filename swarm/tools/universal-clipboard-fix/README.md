# Universal Clipboard image fix

macOS can deliver an image copied from an iPhone as only a `public.file-url`
into its Universal Clipboard staging directory. The Swarm paste handler supports
file URLs, but some Codex/terminal surfaces read the pasteboard directly and
need real image data. `uclipfix` watches for that specific remote clipboard item
and replaces it with PNG and TIFF representations.

Install it on a Mac with:

```sh
bash tools/universal-clipboard-fix/install.sh
```

The installer compiles the Swift helper and registers a per-user LaunchAgent.
It never changes ordinary local clipboard copies. Check conversion events with:

```sh
tail -f ~/Library/Logs/uclipfix.log
```

If the log reports a TCC/read failure, grant Full Disk Access to the installed
`uclipfix` binary and restart the LaunchAgent.
