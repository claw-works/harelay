// Runs the relay (127.0.0.1:15478) and the Vite dev server (127.0.0.1:5173) together.
const port = process.env.PORT ?? "15478";
const procs = [
  Bun.spawn(["bun", "packages/relay/src/main.ts"], { env: { ...process.env, PORT: port }, stdout: "inherit", stderr: "inherit" }),
  Bun.spawn(["bun", "run", "dev"], { cwd: "packages/web", stdout: "inherit", stderr: "inherit" }),
];
console.log(`relay ws://127.0.0.1:${port}/ws  ·  web http://127.0.0.1:5173`);
console.log(`pair with: bun run agent pair --web http://127.0.0.1:5173`);
const stop = () => { for (const p of procs) p.kill(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
const code = await Promise.race(procs.map((p) => p.exited));
for (const p of procs) p.kill();
process.exit(code);
export {}; // make this a module (top-level await, scoped names)
