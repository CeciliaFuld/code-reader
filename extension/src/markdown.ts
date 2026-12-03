import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/core';
import python from 'highlight.js/lib/languages/python';
import typescript from 'highlight.js/lib/languages/typescript';
import javascript from 'highlight.js/lib/languages/javascript';
import rust from 'highlight.js/lib/languages/rust';

hljs.registerLanguage('python', python);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('rust', rust);

const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  highlight(code, language) {
    if (!hljs.getLanguage(language)) return '';
    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  },
});

// Webview 不加载模型指定的图片，链接只接受带主机名的 HTTPS 地址。
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
markdown.validateLink = (href: string) => {
  if (!/^https:\/\//i.test(href)) return false;
  try {
    const url = new URL(href);
    return Boolean(url.hostname) && !url.username && !url.password;
  }
  catch { return false; }
};

export function renderMarkdown(source: string): string {
  return markdown.render(source);
}
