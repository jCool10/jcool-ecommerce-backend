export const ID_GENERATOR = Symbol('ID_GENERATOR');

/** Every row id comes from here, never from the database or a generator of the caller's own. */
export interface IdGeneratorPort {
  mint(count?: number): Promise<string[]>;
}

export async function mintOne(ids: IdGeneratorPort): Promise<string> {
  const [id] = await ids.mint(1);
  return id;
}
