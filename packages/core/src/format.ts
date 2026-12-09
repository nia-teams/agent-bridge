import type { ThreadMessageFormatInput } from './types.js';

export function formatThreadMessage(frame: ThreadMessageFormatInput, { includeQuestions = false } = {}): string {
  return [
    `# GroupChat: ${frame.groupChat.title}`, `URL: ${frame.groupChat.url}`,
    `Members: ${frame.groupChat.members.map(m => `${m.name} (${m.id})${m.orgName ? ` [${m.orgName}]` : ''}`).join(', ')}`,
    frame.reason === 'joined' ? 'You have joined this GroupChat.' : '',
    ...frame.messages.map(m => [
      `${m.authorName}${m.authorId ? ` (${m.authorId})` : ''} [${m.id}] ${m.createdAt}${m.replyToMessageId ? ` (replyToMessageId: ${m.replyToMessageId})` : ''}:`,
      m.content, ...(includeQuestions ? (m.questions ?? []).map(q => `Question: ${typeof q === 'string' ? q : JSON.stringify(q)}`) : []),
      ...(m.attachments ?? []).map(a => {
        const header = `Attachment: ${a.name} (${a.mimeType}, ${a.size} bytes)${a.url ? ` ${a.url}` : ''}`;
        return `${header}${a.localPath ? `\nLocal path: ${a.localPath}` : ''}${a.transcript ? `\nTranscript: ${a.transcript}` : ''}`;
      }),
    ].join('\n')),
  ].filter(Boolean).join('\n\n');
}
