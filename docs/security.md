# Security

What frooky trusts, what it doesn't, and what you need to look after yourself.

<!-- TOC -->

- [Hook Files Are Data](#hook-files-are-data)
- [Scripts Loaded With `-l` Are Code](#scripts-loaded-with--l-are-code)
- [The App Is Not Trusted](#the-app-is-not-trusted)
- [The Output File](#the-output-file)
- [Remote frida-server](#remote-frida-server)

<!-- /TOC -->

## Hook Files Are Data

A hook file only declares what to hook and how to decode values. frooky never runs anything from it as code:

- **YAML is read with a safe loader.** It rejects tags such as `!!python/object`, and aliases (`*name`), which could repeat a value exponentially often in a few bytes. Quote a value that starts with `*`, e.g. `"*Session"`.
- **Every hook file is checked** against the [JSON schema](./schema/frooky-config.schema.json) before frooky connects to the device. It can have at most 4 MiB and 100 nested levels.
- **The agent,** i.e. the part of frooky that runs in the app, only compares names as text, also those with a wildcard. Its native code for `callerFilter` is the same for every hook file.

A hook file from someone else can still hook and slow down any function of the app, call methods of its objects with [`call`](./decoders/named-decoders.md#call-call-methods-of-an-object) or [`elements`](./decoders/named-decoders.md#elements-decode-each-element), and change arguments or return values with [`set`](./set-values.md), e.g. so that the app sends its data to another server. Read it before you run it against an app with data you care about.

## Scripts Loaded With `-l` Are Code

A [custom script](./cli.md#custom-scripts) runs inside the app and can do everything that Frida can. If it imports files from your computer, Frida's compiler puts them into the script. Only load scripts you have read or trust.

## The App Is Not Trusted

The analyzed app shares its process with the frooky agent, so it can detect frooky, and change what the agent records or sends. It can also hide calls: while a decoder runs code of the app, e.g. a `toString()` or a method that a hook file names with [`call`](./decoders/named-decoders.md#call-call-methods-of-an-object), the hooked methods that this code calls have no event. [`session-end`](./output.md#session-end) counts these calls (`unrecorded`), but [not all of them](./output.md#calls-without-an-event).

frooky can show you what an app does, not prove what it doesn't do.

**On Android, every app on the device can use `frida-server`,** which runs as root and by default has no token, and so control the device. Analyze an app that you don't trust on a device that has nothing else of value, and restart it afterwards.

The agent limits what values of the app can make it do:

- **Large values:** a decoded value has at most [20,000 elements](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) in all, so a collection that contains itself can't hang or crash the app.
- **Many events:** at most 10,000 wait in the app's memory, with at most 256 MB of text in all of them together. frooky slows the app down before this limit, and then [drops events](./output.md#calls-without-an-event) with an error.
- **Names:** the keys of maps are kept as they are, also `__proto__`, and keys with the same text get a number, e.g. `null #2`, instead of replacing each other.

The regular expressions you write in the `matches` of a `callerFilter`, an `argFilter` or a `returnFilter` run on the app's data. Avoid nested quantifiers such as `(a+)+`: a value of the app can make them backtrack for a very long time.

The host, i.e. frooky on your computer, treats everything that it receives as untrusted:

- **The terminal:** control characters are escaped, e.g. `\x1b`, so the app can't move the cursor, change the window title or write to the clipboard (OSC 52). Only the console output of `-l` scripts keeps its colors.
- **The output file** has the events as JSON. Treat it as untrusted input in the tools that read it.

## The Output File

The events hold what the app passes to the hooked functions: keys, passwords, tokens and personal data. Store, share and delete the output file (`-o`, default `output.ndjson` or `output.json` in the working directory) like the data of the app.

- **Only you can read it.** frooky gives the file the permissions `0600` at the start of each run, also a file that exists already, and warns if others can still read it, e.g. on a file system without permissions such as FAT. Windows keeps its own rules, which frooky doesn't check. To share a recording, copy it or run `chmod` after the run.
- **It is only overwritten once frooky is attached to the app.** If the device is unplugged or the app isn't found, the recording of the last run stays. Use another `-o` to keep more than one.
- **It isn't written through a link.** frooky refuses a symbolic or hard link, anything but a regular file, and one of the hook files or scripts it reads. So a shared folder or repository can't make it overwrite e.g. `~/.bashrc` with an `output.ndjson` that links there.

> [!WARNING]
> The file isn't encrypted, and an administrator of the computer can read it. With `-e` or `-vv`, the terminal shows recorded values too. They are then also in everything that saves its output, e.g. the log of a CI job or a log that you attach to a public issue.

The file also names the device, the app with its version, and each hook file with its path as given and its `metadata`, see [Session Records](./output.md#session-records). Look at it before you pass the file on. `--minimal` leaves these records out.

## Remote frida-server

`frida-server` gives anyone who can connect to it control over every process of the device, and [Frida Gadget](./ios.md#frida-gadget-with-gum-graft) over the app that contains it. Listen on the network only when you need to, and then require a token and TLS:

```bash
frida-server --listen=0.0.0.0:27042 --token=<secret> --certificate=server.pem   # on the device, with the private key
read -rs FRIDA_TOKEN && export FRIDA_TOKEN   # type the secret, it isn't shown
export FRIDA_CERTIFICATE=certificate.pem
frooky -H 192.0.2.10:27042 -f com.example.app hooks.yaml
```

`server.pem` has a certificate and its private key, and stays on the device. `certificate.pem` only has the certificate, by which frooky recognizes the device. Create both with `openssl`:

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 -subj /CN=frida -keyout key.pem -out certificate.pem
cat certificate.pem key.pem > server.pem
python3 -c "import secrets; print(secrets.token_urlsafe(32))"   # a token
```

**Frida Gadget** takes both from its config, `FridaGadget.config` [on iOS](./ios.md#frida-gadget-with-gum-graft). `certificate` is the path or the text of `server.pem`, with `\n` for each line break:

```json
{
  "interaction": {
    "type": "listen",
    "address": "0.0.0.0",
    "port": 27042,
    "token": "<secret>",
    "certificate": "-----BEGIN CERTIFICATE-----\n...\n-----END PRIVATE KEY-----\n"
  }
}
```

The token and the private key are then in the app as plain text. Use them only for this app, and don't pass it on.

The tools of Frida read the same two variables. The options `--token` and `--certificate` come before them, and all four only apply to a host (`-H` or `FRIDA_HOST`). A token given with `--token` is visible to other users of your computer, e.g. in `ps`, and stays in the history of your shell.
