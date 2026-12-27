// esbuild loads stylesheets as text, so they can be applied through adoptedStyleSheets.
declare module "*.css" {
  const css: string;
  export default css;
}
