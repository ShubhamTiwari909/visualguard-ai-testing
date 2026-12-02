import action from "../../../../../action/action.yml?raw";

export function GET() {
  return new Response(action, { headers: { "Content-Type": "application/yaml; charset=utf-8" } });
}
