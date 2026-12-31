import { Children, isValidElement, type ComponentProps } from "react";
import type { ExtraProps } from "react-markdown";
import { UpdateDiagramLightbox } from "./update-diagram-lightbox";

type UpdateMarkdownAnchorProps = ComponentProps<"a"> & ExtraProps;

function isDiagramLink({ href, children }: UpdateMarkdownAnchorProps) {
  return Boolean(
    href?.startsWith("/") &&
      href.endsWith(".svg") &&
      Children.toArray(children).some(
        (child) => isValidElement(child) && child.type === "img",
      ),
  );
}

// The lightbox renders a dialog next to its link. Browsers implicitly close
// a paragraph before a dialog, changing the server markup before hydration.
export function UpdateMarkdownParagraph({ children }: ComponentProps<"p">) {
  const hasDiagram = Children.toArray(children).some(
    (child) =>
      isValidElement<UpdateMarkdownAnchorProps>(child) &&
      child.type === UpdateMarkdownAnchor &&
      isDiagramLink(child.props),
  );
  return hasDiagram ? <div>{children}</div> : <p>{children}</p>;
}

export function UpdateMarkdownAnchor(props: UpdateMarkdownAnchorProps) {
  const { href, children, className, node, ...anchorProps } = props;
  void node;

  if (!href || !isDiagramLink(props)) {
    return (
      <a {...anchorProps} href={href} className={className}>
        {children}
      </a>
    );
  }

  return (
    <UpdateDiagramLightbox
      anchorProps={{ ...anchorProps, className }}
      href={href}
    >
      {children}
    </UpdateDiagramLightbox>
  );
}
