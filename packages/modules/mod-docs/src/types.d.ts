/**
 * markdown-it-container ships no types.
 *
 * Declared here rather than pulled from DefinitelyTyped: the package is one
 * function, this is the whole of the surface we use, and a types package for
 * it would be a fifth dependency to keep in step with the four real ones.
 */
declare module "markdown-it-container" {
  import type MarkdownIt from "markdown-it";

  interface ContainerOptions {
    validate?: (params: string) => boolean;
    render?: (
      tokens: { info: string; nesting: number }[],
      idx: number,
    ) => string;
    marker?: string;
  }
  const plugin: (
    md: MarkdownIt,
    name: string,
    options?: ContainerOptions,
  ) => void;
  export default plugin;
}
