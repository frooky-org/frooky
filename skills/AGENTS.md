# Notes on the skill for users

`skills/frooky/` is the skill that users of frooky install into their own agent, e.g. to write the hooks of a MASTG demo. `.agents/skills/frooky` is a symlink to it, so it is also the skill for the hook files of this repository. The other skills in `.agents/skills/` are for developing frooky and aren't published.

- **It works without this repository.** It links to the docs by their URL on GitHub, never by a path, and has what a writer needs most in its own `references/`. Here, read the page in `docs/` that a URL names.
- **It only states what the docs state.** A fact has its home in `docs/` ([write-docs](../.agents/skills/write-docs/SKILL.md)); the skill has the workflow, the rules and a short reference. The rules for people are in `docs/best-practices.md`: change both. Change both when the hook-file format or a measured factor changes.
- **Its YAML is checked.** The host unit tests validate every hook file and hook collection in its `yaml` blocks, so write an example as a whole collection where possible. The rules for examples are those of the `write-docs` skill ("Examples").
- **Its factors are rounded** from `docs/performance.md` ("5x to 7x", "up to 3x"), without measured times.
- **To validate a hook file**, without a device: `uv run frooky --validate <hook file>...`
