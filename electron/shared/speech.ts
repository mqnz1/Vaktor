const MAX_SPEECH_CHARS = 12_000;

export function speechFriendlyText(value: string): string {
  let text = value.replace(/\r\n/g, '\n');
  text = text.replace(/```[\s\S]*?```/g, '. Bloco de código omitido. ');
  text = text.replace(/~~~[\s\S]*?~~~/g, '. Bloco de código omitido. ');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/<[^>]+>/g, ' ');
  text = text.replace(/^[ \t]*#{1,6}[ \t]*/gm, '');
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '. ');
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/[*_~]/g, '');
  text = text.replace(/\|/g, ', ');
  text = text.replace(/\n{2,}/g, '. ');
  text = text.replace(/\n/g, ' ');
  text = text.replace(/\s+/g, ' ');
  text = text.replace(/\s+([,.;:!?])/g, '$1');
  text = text.replace(/([,;:])(?=\S)/g, '$1 ');
  text = text.replace(/\.{2,}/g, '.');
  text = text.replace(/^[.\s]+/, '');
  text = text.trim();

  if (text.length > MAX_SPEECH_CHARS) {
    const slice = text.slice(0, MAX_SPEECH_CHARS);
    const cut = Math.max(
      slice.lastIndexOf('. '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf('? '),
    );
    text = `${slice.slice(0, cut > 0 ? cut + 1 : MAX_SPEECH_CHARS).trim()} ...`;
  }

  return text;
}
