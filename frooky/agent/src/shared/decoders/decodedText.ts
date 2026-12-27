// The characters of the texts that were decoded since an event was queued. Counted where a text is read, as a walk through
// all values of each event would make hooks slower. All threads share it, so it is only right in total.
let decodedText = 0;

export function countText(text: string): string {
  decodedText += text.length;
  return text;
}

export function takeDecodedText(): number {
  const length = decodedText;
  decodedText = 0;
  return length;
}
