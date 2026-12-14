const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const readSchema = (relativePath) => readBuiltSchema(`/schemas/${relativePath}`);
const fixture = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, '../static/test-vectors/canonical-aspect-alternates.json'),
  'utf8',
));

let validators;
async function compile() {
  if (validators) return validators;
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    discriminator: true,
    loadSchema: async (uri) => readSchema(uri.replace('/schemas/', '')),
  });
  addFormats(ajv);
  validators = {
    image: await ajv.compileAsync(readSchema('core/assets/image-asset.json')),
    video: await ajv.compileAsync(readSchema('core/assets/video-asset.json')),
    card: await ajv.compileAsync(readSchema('core/assets/card-asset.json')),
    base: await ajv.compileAsync(readSchema('formats/canonical/_base.json')),
  };
  return validators;
}

const errors = (validate) => JSON.stringify(validate.errors, null, 2);
const image = (width, height, extra = {}) => ({
  asset_type: 'image', url: `https://cdn.example/${width}x${height}.jpg`, width, height, ...extra,
});
const video = (width, height, extra = {}) => ({
  asset_type: 'video', url: `https://cdn.example/${width}x${height}.mp4`, width, height, ...extra,
});

test('every reference vector is schema-valid, so each violation is semantic', async () => {
  const { image: imageV, video: videoV, card: cardV, base } = await compile();
  for (const vector of fixture.vectors) {
    assert.equal(base({ slots: [vector.slot] }), true, `${vector.id} slot: ${errors(base)}`);
    if (!('value' in vector)) continue;
    const values = Array.isArray(vector.value) ? vector.value : [vector.value];
    for (const value of values) {
      const validate = { image: imageV, video: videoV, card: cardV }[value.asset_type];
      assert.equal(validate(value), true, `${vector.id} value: ${errors(validate)}`);
    }
  }
});

test('an image or video asset carries alternates of its own asset type', async () => {
  const { image: imageV, video: videoV, card } = await compile();
  assert.equal(imageV(image(1080, 1080, { aspect_alternates: [image(1080, 1920)] })), true, errors(imageV));
  assert.equal(videoV(video(1080, 1920, { aspect_alternates: [video(1920, 1080)] })), true, errors(videoV));
  assert.equal(
    card({ asset_type: 'card', media: image(1080, 1080, { aspect_alternates: [image(1080, 1920)] }) }),
    true,
    errors(card),
  );
  assert.equal(imageV(image(1080, 1080, { aspect_alternates: [video(1080, 1920)] })), false, 'image with a video alternate');
  assert.equal(videoV(video(1080, 1920, { aspect_alternates: [image(1080, 1080)] })), false, 'video with an image alternate');
});

test('alternates do not nest and are not empty', async () => {
  const { image: imageV } = await compile();
  const nested = image(1080, 1080, {
    aspect_alternates: [image(1080, 1920, { aspect_alternates: [image(1080, 1350)] })],
  });
  assert.equal(imageV(nested), false, 'an alternate carrying its own alternates');
  assert.equal(imageV(image(1080, 1080, { aspect_alternates: [] })), false, 'an empty alternates array');
  assert.equal(imageV(image(1080, 1080, { aspect_alternates: [{ asset_type: 'image', url: 'https://cdn.example/vt.jpg' }] })), false, 'an alternate without dimensions');
});

test('an asset aspect_ratio is a W:H string', async () => {
  const { image: imageV } = await compile();
  assert.equal(imageV(image(1200, 628, { aspect_ratio: '1.91:1' })), true, errors(imageV));
  assert.equal(imageV(image(1080, 1080, { aspect_ratio: 'square' })), false, 'a named ratio');
});

test('slot aspect-ratio fields apply to image, video, and card slots only', async () => {
  const { base } = await compile();
  const slot = (fields) => ({ slots: [fields] });
  for (const assetType of ['image', 'video', 'card']) {
    assert.equal(
      base(slot({ asset_group_id: 'main', asset_type: assetType, aspect_ratios: ['1:1', '9:16'], required_aspect_ratios: [{ any_of: ['1:1'] }] })),
      true,
      `${assetType}: ${errors(base)}`,
    );
  }
  assert.equal(base(slot({ asset_group_id: 'headline', asset_type: 'text', aspect_ratios: ['1:1'] })), false, 'text slot');
  assert.equal(base(slot({ asset_group_id: 'audio', asset_type: 'audio', required_aspect_ratios: [{ any_of: ['1:1'] }], aspect_ratios: ['1:1'] })), false, 'audio slot');
});

test('required_aspect_ratios needs aspect_ratios and well-formed groups', async () => {
  const { base } = await compile();
  const slot = (fields) => ({ slots: [{ asset_group_id: 'image_main', asset_type: 'image', ...fields }] });
  assert.equal(base(slot({ required_aspect_ratios: [{ any_of: ['1:1'] }] })), false, 'without aspect_ratios');
  assert.equal(base(slot({ aspect_ratios: ['1:1'], required_aspect_ratios: [{}] })), false, 'group without any_of');
  assert.equal(base(slot({ aspect_ratios: ['1:1'], required_aspect_ratios: [{ any_of: [] }] })), false, 'empty group');
  assert.equal(base(slot({ aspect_ratios: ['1:1'], required_aspect_ratios: [] })), false, 'no groups');
  assert.equal(base(slot({ aspect_ratios: ['square'] })), false, 'a named ratio');
  assert.equal(base(slot({ aspect_ratios: ['1:1', '1:1'] })), false, 'a repeated ratio');
});

test('a slot cannot combine a density rendition set with aspect-ratio fields', async () => {
  const { base } = await compile();
  const slot = (fields) => ({ slots: [{ asset_group_id: 'image_main', asset_type: 'image', pixel_ratios: [1, 2], ...fields }] });
  assert.equal(base(slot({ aspect_ratios: ['1:1', '9:16'] })), true, `density acceptance with aspect ratios: ${errors(base)}`);
  assert.equal(base(slot({ required_pixel_ratios: [1, 2], aspect_ratios: ['1:1'] })), false, 'required densities with aspect ratios');
  assert.equal(
    base(slot({ required_pixel_ratios: [1, 2], aspect_ratios: ['1:1'], required_aspect_ratios: [{ any_of: ['1:1'] }] })),
    false,
    'required densities with required aspect ratios',
  );
});
