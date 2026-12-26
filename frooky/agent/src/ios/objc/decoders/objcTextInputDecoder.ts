import type { DecoderFactory } from "../../../shared/decoders/decoderTypes";
import { membersDecoder } from "../../../shared/decoders/membersDecoder";
import { isMainThread } from "../../../shared/jsThread";

// UIKit sends these to the object itself while one of the getters runs.
const CALLED_BY_UIKIT = ["isSecureTextEntry", "forwardingTargetForSelector:"];

// A text field or a text view by these getters. UIKit only allows them on the main thread, so the next decoder shows the object
// on any other one.
export const textInput = (...getters: string[]): DecoderFactory =>
  Object.assign<DecoderFactory, Pick<DecoderFactory, "calls">>(
    (context) => {
      const read = membersDecoder(context, { call: getters });
      return (object) => (isMainThread() ? read(object) : undefined);
    },
    { calls: [...getters, ...CALLED_BY_UIKIT] },
  );
