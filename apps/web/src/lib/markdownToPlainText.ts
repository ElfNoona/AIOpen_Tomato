/**
 * Convert raw LLM markdown into clean, human-readable plain text for chat bubbles.
 */
export function markdownToPlainText(markdown: string): string {
  if (!markdown) return '';

  let text = markdown.replace(/\r\n/g, '\n');

  // Remove fenced code block delimiters while keeping inner text
  text = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1');

  // Convert images and links to their visible label
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

  // Strip inline code backticks
  text = text.replace(/`([^`]+)`/g, '$1');

  // Strip bold, italic, and strikethrough markers carefully
  text = text.replace(/\*\*([\s\S]+?)\*\*/g, '$1');
  text = text.replace(/__([\s\S]+?)__/g, '$1');
  text = text.replace(/~~([\s\S]+?)~~/g, '$1');
  text = text.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\w)/g, '$1$2');
  text = text.replace(/(^|[^\w_])_([^_\n]+?)_(?!\w)/g, '$1$2');

  // Process line-level markdown structures
  text = text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (/^[-*_]{3,}$/.test(trimmed)) return '';
      // Headings -> plain text
      let clean = line.replace(/^\s{0,3}#{1,6}\s+/, '');
      // Blockquotes -> plain text
      clean = clean.replace(/^\s{0,3}>\s?/, '');
      // Unordered bullets -> readable plain-text dot
      clean = clean.replace(/^\s*[-*+]\s+/, '• ');
      return clean;
    })
    .join('\n');

  return text.replace(/\n{3,}/g, '\n\n').trim();
}

