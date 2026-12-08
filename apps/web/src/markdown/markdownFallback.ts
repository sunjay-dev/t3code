import type { Element, ElementContent, Root } from "hast";
import type { Root as MdastRoot, RootContent as MdastContent } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  CHAT_USER_MARKDOWN_REMARK_PLUGINS,
  remarkAssistantInsights,
} from "@t3tools/shared/markdownPipeline";
import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { resolveChangeRequestMediaUrl } from "@t3tools/client-runtime/pull-request-references";
import type { WordsHastOptions } from "./wordsHast";

function remarkHandleRawHtml(mode: "escape" | "skip") {
  return () => (tree: MdastRoot) => {
    const visit = (node: { children?: MdastContent[] }) => {
      if (!node.children) return;
      for (let index = node.children.length - 1; index >= 0; index--) {
        const child = node.children[index]!;
        if (child.type === "html") {
          if (mode === "skip") {
            node.children.splice(index, 1);
          } else {
            node.children[index] = {
              type: "text",
              value: child.value,
              ...(child.position ? { position: child.position } : {}),
            };
          }
        } else if ("children" in child) {
          visit(child);
        }
      }
    };
    visit(tree);
  };
}

type FallbackProcessor = Processor<MdastRoot, MdastRoot, Root, Root>;

const processors = new Map<string, FallbackProcessor>();

function getProcessor(options: WordsHastOptions): FallbackProcessor {
  const { extensions } = options;
  const htmlMode =
    extensions.preview || extensions.inert ? "skip" : options.escapeHtml ? "escape" : "raw";
  const key = [
    options.breaks ? "1" : "0",
    extensions.userMessage ? "1" : "0",
    options.insights ? "1" : "0",
    htmlMode,
  ].join(":");
  const cached = processors.get(key);
  if (cached) return cached;

  const processor = unified()
    .use(remarkParse)
    .use(options.breaks ? CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS : CHAT_MARKDOWN_REMARK_PLUGINS);
  if (extensions.userMessage) {
    processor.use(CHAT_USER_MARKDOWN_REMARK_PLUGINS);
  }
  if (options.insights) {
    processor.use(remarkAssistantInsights);
  }
  if (htmlMode !== "raw") {
    processor.use(remarkHandleRawHtml(htmlMode));
  }
  processor
    .use(remarkRehype, { allowDangerousHtml: htmlMode === "raw" })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);

  const typed = processor as unknown as FallbackProcessor;
  processors.set(key, typed);
  return typed;
}

function applyExtensions(
  node: Root | Element,
  options: WordsHastOptions,
  inLink: boolean,
  inCode: boolean,
) {
  const { githubEmoji, changeRequest } = options.extensions;
  if (!githubEmoji && !changeRequest) return;
  const children = node.children as ElementContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === "text") {
      if (inCode) continue;
      if (githubEmoji && child.value.includes(":")) {
        child.value = expandGithubEmojiAliases(child.value);
      }
      if (!inLink && changeRequest?.autolinks) {
        const found = changeRequest.autolinks(child.value);
        if (found.length > 0) {
          const linked: ElementContent[] = [];
          let start = 0;
          for (const reference of found) {
            if (start < reference.index) {
              linked.push({ type: "text", value: child.value.slice(start, reference.index) });
            }
            linked.push({
              type: "element",
              tagName: "a",
              properties: {
                href: reference.url,
                dataPullRequestAutolink: reference.kind,
              },
              children: [{ type: "text", value: reference.label }],
            });
            start = reference.index + reference.text.length;
          }
          if (start < child.value.length) {
            linked.push({ type: "text", value: child.value.slice(start) });
          }
          children.splice(index, 1, ...linked);
          index += linked.length - 1;
        }
      }
      continue;
    }
    if (child.type !== "element") continue;
    if (changeRequest && child.tagName === "img" && typeof child.properties.src === "string") {
      child.properties.src = resolveChangeRequestMediaUrl(
        child.properties.src,
        changeRequest.repositoryUrl,
      );
    }
    applyExtensions(
      child,
      options,
      inLink || child.tagName === "a",
      inCode || child.tagName === "code" || child.tagName === "pre",
    );
  }
}

export function fallbackWordsHast(text: string, options: WordsHastOptions): Root {
  const processor = getProcessor(options);
  const tree = processor.runSync(processor.parse(text), text);
  applyExtensions(tree, options, false, false);
  return tree;
}

const treeProcessors = new Map<string, FallbackProcessor>();

export function fallbackMarkdownTree(
  markdown: string,
  options: { skipHtml?: boolean; escapeHtml?: boolean; singleTilde?: boolean } = {},
): Root {
  const singleTilde = options.singleTilde !== false;
  const htmlMode = options.skipHtml ? "skip" : options.escapeHtml ? "escape" : "raw";
  const key = `${singleTilde ? "1" : "0"}:${htmlMode}`;
  let processor = treeProcessors.get(key);
  if (!processor) {
    const builder = unified()
      .use(remarkParse)
      .use(remarkGfm, { singleTilde })
      .use(remarkCjkFriendly)
      .use(remarkCjkFriendlyGfmStrikethrough, { singleTilde });
    if (htmlMode !== "raw") {
      builder.use(remarkHandleRawHtml(htmlMode));
    }
    builder.use(remarkRehype, { allowDangerousHtml: htmlMode === "raw" });
    processor = builder as unknown as FallbackProcessor;
    treeProcessors.set(key, processor);
  }
  return processor.runSync(processor.parse(markdown), markdown);
}
