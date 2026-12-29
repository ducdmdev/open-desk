const LONGEST = 9;
const NUMBER_WORDS = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|once|twice|dozen)\b/i;
const DASH = /[\u2012-\u2015]|(^|\s)-(\s|$)|--/;
const MISSING = /undefined|null|NaN|Invalid|not set/;

function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.?])\s+(?=[A-Z0-9#])/).filter((sentence) => sentence !== '');
}

export function brokenVoice(text: string): string[] {
  const long = sentencesOf(text).filter((sentence) => sentence.split(/\s+/).length > LONGEST);
  return [
    ...long.map((sentence) => `more than ${LONGEST} words: ${sentence}`),
    ...(NUMBER_WORDS.test(text) ? [`a number written as a word: ${text}`] : []),
    ...(DASH.test(text) ? [`a dash as punctuation: ${text}`] : []),
    ...(text.includes('!') ? [`an exclamation mark: ${text}`] : []),
    ...(MISSING.test(text) ? [`missing data shown: ${text}`] : []),
  ];
}
