# Skills for Users of frooky

[`frooky/`](./frooky/SKILL.md) is a skill in the [Agent Skills](https://agentskills.io) format. With it, an AI coding agent writes and checks frooky hook files, e.g. for the demos of the [OWASP MASTG](https://mas.owasp.org/MASTG/). Its [rules](./frooky/SKILL.md#rules) also serve as a guide for people: what to hook, how to keep a hook file readable, how to cut the noise, and what keeps the app fast.

| File                                  | Content                                                                       |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| [`SKILL.md`](./frooky/SKILL.md)       | What frooky is, the workflow, what differs between the hook kinds, the rules  |
| [`references/`](./frooky/references/) | A short reference per hook kind, and for settings, decoders, filters and runs |

## Installation

Copy the folder to where your agent looks for skills, e.g. `.agents/skills/` in your project:

```bash
git clone --depth 1 https://github.com/frooky-org/frooky.git
mkdir -p .agents/skills
cp -r frooky/skills/frooky .agents/skills/
```

To use it in all your projects, copy it into the skills folder of your user account instead, see the documentation of your agent.

The skill describes the hook-file format of the branch you copy it from. To match an installed release, clone its tag, e.g. `--branch v0.13.0`, the first one with the skill.

The skill needs no access to this repository: it links to the [documentation](../docs/README.md) by URL. The skills for developing frooky are in [`.agents/skills/`](../.agents/skills/), see [AGENTS.md](../AGENTS.md#skills).
