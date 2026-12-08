// Entry point of the "notify" edge function. All the logic is in app.ts.
import { handler } from "./app.ts";

Deno.serve(handler);
