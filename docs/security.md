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

- YAML is read with a safe loader: tags such as `!!python/object` are rejected, and so are aliases (`*name`), which could repeat a value exponentially often in a few bytes. Quote a value that starts with `*`, e.g. `"*Session"`.
- Every hook file is checked against the [JSON schema](./schema/frooky-config.schema.json) before frooky connects to the device, and is at most 4 MiB and nested at most 100 levels deep. Names of classes, methods, modules and symbols can't contain control characters.
- The agent, i.e. the part of frooky that runs in the app, doesn't run anything from a hook file as code either. It matches names, also those with a wildcard, as text, and its native code for `callerFilter` is the same for every hook file.

A hook file from someone else can still hook and slow down any function of the app, call methods of its objects with [`call`](./decoders/named-decoders.md#call-call-methods-of-an-object) or [`elements`](./decoders/named-decoders.md#elements-decode-each-element), and change arguments or return values with [`set`](./set-values.md). Read it before you run it against an app with data you care about.

## Scripts Loaded With `-l` Are Code

A [custom script](./cli.md#custom-scripts) runs inside the app and can do everything that Frida can. If it imports files from your computer, Frida's compiler puts them into the script. Only load scripts you have read or trust.

## The App Is Not Trusted

The analyzed app shares its process with the frooky agent. It can detect frooky, and change what the agent records or sends. It can also make calls that frooky doesn't record: while a decoder runs code of the app, e.g. a `toString()`, a `-description` or a method that a hook file names with [`call`](./decoders/named-decoders.md#call-call-methods-of-an-object), the hooked methods that this code calls have no event. The [`session-end`](./output.md#session-end) record counts these calls (`unrecorded`), but [not all of them](./output.md#calls-without-an-event).

frooky can show you what an app does, not prove what it doesn't do.

The agent limits what values of the app can make it do:

- A decoded value expands at most 20,000 elements in all (see [limits](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)), so a collection that contains itself can't hang or crash the app.
- At most 10,000 events wait in the app's memory, with at most 256 MB of text in all of them together, so large values can't fill it. frooky slows the app down before this limit, and at the limit, it drops events with an error, see [Calls Without an Event](./output.md#calls-without-an-event).
- Keys of maps and dictionaries are kept as they are, also `__proto__`. Keys whose text is equal get a number, e.g. `null #2`, instead of replacing each other.
- Names are matched against wildcard patterns in time proportional to the length of the pattern times the length of the name, so that no name of the app can make this take very long.

The regular expressions you write in the `matches` of a `callerFilter`, an `argFilter` or a `returnFilter` run on the app's data. Avoid nested quantifiers such as `(a+)+`: a value of the app can make them backtrack for a very long time.

The host, i.e. frooky on your computer, treats everything that it receives as untrusted:

- Text from the agent is printed with control characters escaped, e.g. `\x1b`, so it can't move the cursor, change the window title or write to the clipboard (OSC 52). Only the console output of `-l` scripts keeps its colors.
- The events are written to the output file as JSON. Treat the file as untrusted input in the tools that read it.

## The Output File

The events hold what the app passes to the hooked functions: keys, passwords, tokens and personal data. Store, share and delete the output file (`-o`, default `output.ndjson` or `output.json` in the working directory) like the data of the app.

- **Only you can read it.** frooky gives the file the permissions `0600` at the start of each run, also a file that exists already. To share a recording, copy it or run `chmod` after the run. Windows, and file systems without permissions such as FAT or some network shares, keep their own rules. frooky warns if others can still read the file, e.g. because it belongs to another user.
- **It is only overwritten once frooky is attached to the app.** If the device is unplugged or the app isn't found, the recording of the last run stays. Use another `-o` to keep more than one.
- **It isn't written through a link.** frooky refuses a symbolic link, anything but a regular file, and one of the hook files or scripts it reads. A shared folder or repository can't make it overwrite e.g. `~/.bashrc` by containing an `output.ndjson` that links there. To write through a link on purpose, give the file it links to.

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

`server.pem` has a certificate and its private key, and stays on the device. `certificate.pem` only has the certificate, by which frooky recognizes the device. Create both, also for Frida Gadget, with `openssl`:

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 -subj /CN=frida -keyout key.pem -out certificate.pem
cat certificate.pem key.pem > server.pem
```

The tools of Frida read the same two variables. The options `--token` and `--certificate` come before them, and all four only apply to a host (`-H` or `FRIDA_HOST`). A token given with `--token` is visible to other users of your computer, e.g. in `ps`, and stays in the history of your shell.
