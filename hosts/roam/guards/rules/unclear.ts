// The one class of risk that the owner may allow for a whole session: nothing but doubt about what a command does. A file
// of its own, because the card in the page and the server read it too.

/** In the words a person reads after "Only the owner may answer:". */
export const UNCLEAR = 'nobody can tell beforehand what this command does';

/** Whether nothing else makes a call high-risk. Also true without any risk. */
export const onlyUnclear = (risks: readonly string[]): boolean => risks.every((risk) => risk === UNCLEAR);
