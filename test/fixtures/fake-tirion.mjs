// Stands in for the `tirion` binary: reads the prompt from standard input and writes a
// `result-json` document, and a session export, where the real command line says to.
import { writeFileSync } from "node:fs";

let prompt = "";
for await (const chunk of process.stdin.setEncoding("utf8")) prompt += chunk;

const args = process.argv.slice(2);
const argAfter = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const result = {
  schema_version: 1,
  session_id: "sess_fake0001",
  exit_code: 0,
  exit_classification: "success",
  final_text: JSON.stringify({
    prompt,
    args,
    env: Object.keys(process.env).sort((a, b) => a.localeCompare(b)),
    credential: process.env.ANTHROPIC_API_KEY ?? null,
  }),
};
writeFileSync(argAfter("--result-file"), JSON.stringify(result));
writeFileSync(
  process.env.TIRION_SESSION_EXPORT_FILE,
  JSON.stringify({ session: result.session_id }),
);
process.stdout.write(JSON.stringify(result));
