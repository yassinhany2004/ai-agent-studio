# Hello World plugin

The reference example for the plugin format described in
[`docs/plugins.md`](../../docs/plugins.md). Install it from **Settings → Plugins →
Install from file** by picking this `plugin.json`, or install it from the
built-in catalog.

It adds:

- the command `/hello-world:hello <name>`, which the composer offers when you
  type `/`
- the tool `plugin__hello_world__greet`, which renders a greeting from the
  manifest itself and never touches the network
- the prompt pack `plugin-tour`

It requests no permissions, which is why enabling it needs no approval step.
