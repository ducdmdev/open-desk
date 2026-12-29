# open-desk

A ticket desk that finds errors in your running programs, groups them into tickets, and follows each fix until it is
live. You run it on your own machine, and AI clients such as Claude Code work in it over MCP.

This package starts the demo. You need Docker.

```sh
npx open-desk
```

It opens on <http://localhost:5185>. Everything in it is made up, nothing leaves your computer, and Ctrl+C removes it.
`npx open-desk --port 8080` takes another port.

To install a desk for your team, read the [guide](https://github.com/ducdmdev/open-desk/blob/main/docs/install.md).
