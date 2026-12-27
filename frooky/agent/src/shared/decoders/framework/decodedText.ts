// The characters of the texts that were decoded since an event was queued. Counted where a text is read, as a walk through
// all values of each event would make hooks slower. All threads share it, so it is only right in total.
let decodedText = 0;

export function countText(text: string): string {
  decodedText += text.length;
  return text;
}

// Every text in an event says with `...` that it was cut.
export function textWithMark(cut: readonly [text: string, hasMore: boolean]): string {
  // Not by destructuring, which takes several times as long in QuickJS: this runs for each text of a list.
  return countText(cut[1] ? `${cut[0]}...` : cut[0]);
}

export function takeDecodedText(): number {
  const length = decodedText;
  decodedText = 0;
  return length;
}
