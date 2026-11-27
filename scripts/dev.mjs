import { spawn } from "node:child_process";

const npmCli = process.env.npm_execpath;
if (!npmCli) {
  throw new Error("Start both workspaces with `npm run dev:both`.");
}

const children = ["client", "server"].map((workspace) => {
  const child = spawn(
    process.execPath,
    [npmCli, "run", "dev", "--workspace", `@signalist/${workspace}`],
    { stdio: "inherit" },
  );
  child.on("error", (error) => {
    console.error(`Could not start the ${workspace}:`, error.message);
    stop(1);
  });
  child.on("exit", (code) => {
    if (code && code !== 0) stop(code);
  });
  return child;
});

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
