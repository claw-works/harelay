import { agentVersion } from "../packages/agent/src/version";

const build = Bun.spawn([process.execPath, "build", "--compile", "--define", "HARELAY_STANDALONE=true",
  "--define", "HARELAY_BUILD_VERSION=" + JSON.stringify(agentVersion), "packages/agent/src/cli.ts", "--outfile", "dist/harelay"],
  { stdout: "inherit", stderr: "inherit" });
process.exit(await build.exited);
