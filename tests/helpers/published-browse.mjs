const catalogueFixtureVariant = {
  width: 96,
  height: 64,
  bytes: 155,
  sha256: 'a'.repeat(64),
  encodedSha256: 'b'.repeat(64),
};

export async function attachBrowseFixtures(
  db,
  published,
  variant = catalogueFixtureVariant,
) {
  const statement = (sql, value) => db.prepare(sql).bind(value);
  const { results: publicTags } = await db
    .prepare('SELECT tag_id,name FROM tag_public')
    .all();
  const names = new Map(publicTags.map(({ tag_id, name }) => [tag_id, name]));
  for (let offset = 0; offset < published.length; offset += 100) {
    const photos = published
      .slice(offset, offset + 100)
      .map(
        (
          {
            id,
            firstPublishedAt,
            tagIds,
            revision = 1,
            variants = [variant],
            altText = 'A synthetic photograph',
            metadata,
          },
          index,
        ) => ({
          id,
          version: offset + index + 2,
          snapshot: {
            photoId: id,
            firstPublishedAt,
            revision,
            altText,
            variants,
            tags: tagIds
              .filter((tag) => names.has(tag))
              .map((tag) => ({ id: tag, name: names.get(tag) })),
            metadata: {
              title: 'Frame ' + id,
              caption: 'A published caption for ' + id,
              city: 'Saint-Pierre',
              region: (offset + index) % 101 === 0 ? 'West' : 'East',
              country: 'Canada',
              privateField: 'do-not-project',
              ...metadata,
            },
          },
        }),
      );
    const json = JSON.stringify(photos);
    await db.batch([
      statement(
        `INSERT INTO catalogue_releases
       (version,request_id,base_version,projection_sha256,steps_json,artifacts_json,created_at,sealed_at)
       SELECT json_extract(value,'$.version'),json_extract(value,'$.id'),1,printf('%064d',0),'[]','[]',0,0
       FROM json_each(?)`,
        json,
      ),
      statement(
        `INSERT INTO catalogue_photo_release_jobs (version,photo_id,operation,input_sha256,plan_json)
       SELECT json_extract(value,'$.version'),json_extract(value,'$.id'),'publish',printf('%064d',0),value
       FROM json_each(?)`,
        json,
      ),
      statement(
        `INSERT INTO catalogue_live_photos (photo_id,version)
       SELECT json_extract(value,'$.id'),json_extract(value,'$.version') FROM json_each(?)`,
        json,
      ),
    ]);
  }
}
