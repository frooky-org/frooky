import { BaseDecoder } from "./baseDecoder";

// The class and the id of an object, without what it holds. Only for the registries: in a hook file, `objectId` is a setting.
export class ObjectIdDecoder extends BaseDecoder {
  static override readonly decoderName = "objectId";
  override readonly returnsEventValue = true;

  override fits(): boolean {
    return this.converter.can("identity");
  }

  decode(value: unknown): unknown {
    return this.converter.toObjectId(value);
  }
}
