// Bun bundles these references as text via the import attributes in prompts.ts.
declare module "*.md" {
  const text: string;
  export default text;
}
