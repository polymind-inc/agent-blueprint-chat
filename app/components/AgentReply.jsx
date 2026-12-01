import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const markdownPlugins = [remarkGfm];
const markdownComponents = {
  a: ({ node, href, children, ...props }) => href
    ? <a {...props} href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <span>{children}</span>,
  table: ({ node, ...props }) => (
    <div className="reply-table" role="region" aria-label="Response table" tabIndex={0}><table {...props} /></div>
  ),
};

function replyLink(url) {
  return /^(?:https?:\/\/|mailto:)/i.test(url) ? url : '';
}

export function AgentReply({ text }) {
  return (
    <div className="reply-markdown">
      <Markdown remarkPlugins={markdownPlugins} components={markdownComponents} skipHtml
        disallowedElements={['img']} urlTransform={replyLink}>{text}</Markdown>
    </div>
  );
}
