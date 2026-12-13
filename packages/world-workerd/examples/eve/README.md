# Eve calling workerd workflows

This local example runs two workflows on `@workflow/world-workerd`: an estimate
that sums amounts in cents, and a delayed message that resumes after a durable
timer. Eve calls them through three typed tools: `estimate_total`,
`delay_message` and `check_workflow`.

The workerd service is **unauthenticated and for local use only**. Bind it to
loopback, use non-sensitive sample data, and do not expose it to a network.
The delayed message is a stored result, not a notification. Eve itself runs
separately and stores its sessions in its own World; this example does not
configure `world-workerd` as Eve's session backend.

## Run

From the repository root, use the repository's Node 24 version and build the
workspace dependencies and Worker:

```sh
pnpm exec turbo build --filter=@workflow/world-workerd...
node packages/world-workerd/examples/eve/build.mjs
pnpm --filter @workflow/world-workerd exec workerd serve examples/eve/wrangler.json -s http=127.0.0.1:8787
```

In another terminal, use Node 26, install the example agent's dependencies and
start Eve:

```sh
cd packages/world-workerd/examples/eve/agent-app
npm install
npm run dev
```

Configure a model credential with Eve's `/login` or use an environment
credential supported by the selected model. For example, ask the agent to
estimate `[1250, 499, 250]` cents, or to make a message available after
10 seconds. It returns a run ID; ask it to check that ID after the delay.

For isolated testing or a different local port, set `WORKERD_EXAMPLE_URL` on
the Eve process to the workerd service origin. Its default is
`http://127.0.0.1:8787`. Use the same address in the workerd `-s` option.
The service's `.wrangler/state/workerd` directory holds Durable Object data:
preserve it across restarts. A rebuilt workflow has a different deployment ID,
so keep the original build available until its runs complete.

## Verify without a model

After building the workspace and installing the agent dependencies:

```sh
cd packages/world-workerd/examples/eve/agent-app
npm run typecheck
npm test
```

The test starts a temporary workerd instance, calls the actual Eve tools,
restarts workerd while a timer is waiting, and checks its result. It does not
make model calls or require model credentials.
