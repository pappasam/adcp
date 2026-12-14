const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const fixture = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, '../static/test-vectors/canonical-aspect-alternates.json'),
  'utf8',
));

const TOLERANCE = 0.01;
const ORIENTATION_RATIOS = { vertical: '9:16', horizontal: '16:9', square: '1:1' };

function ratioValue(ratio) {
  const [width, height] = ratio.split(':').map(Number);
  return width / height;
}

function matchesRatio(measured, declared) {
  return Math.abs(measured - declared) <= TOLERANCE * declared;
}

/** The canonical's own ratio constraint for a slot, which the slot's aspect_ratios intersect with. */
function formatRatio(format, slot) {
  switch (format.format_kind) {
    case 'image':
      return slot.asset_group_id === 'image_main' ? format.aspect_ratio : undefined;
    case 'video_hosted':
      return slot.asset_group_id === 'video_main'
        ? format.aspect_ratio ?? ORIENTATION_RATIOS[format.orientation]
        : undefined;
    case 'image_carousel':
      return slot.asset_group_id === 'cards' ? format.card_aspect_ratio : undefined;
    default:
      return undefined;
  }
}

/** Logical sizes an image file in this slot must match, times an accepted pixel ratio. */
function logicalSizes(format, slot) {
  if (format.format_kind === 'image_carousel' && slot.asset_group_id === 'cards') return format.card_image_sizes;
  if (format.format_kind === 'image' && slot.asset_group_id === 'image_main') return format.sizes;
  return undefined;
}

function effectivePixelRatios(format, slot) {
  const topLevel = format.format_kind === 'image' && slot.asset_group_id === 'image_main'
    ? format.pixel_ratios
    : undefined;
  if (topLevel && slot.pixel_ratios) return topLevel.filter(ratio => slot.pixel_ratios.includes(ratio));
  return slot.pixel_ratios ?? topLevel ?? [1];
}

function effectiveAspectRatios(format, slot) {
  if (!slot.aspect_ratios) return { valid: true };
  const canonicalRatio = formatRatio(format, slot);
  const effective = canonicalRatio === undefined
    ? slot.aspect_ratios
    : slot.aspect_ratios.filter(ratio => matchesRatio(ratioValue(ratio), ratioValue(canonicalRatio)));
  if (effective.length === 0) return { valid: false, violation: 'aspect_ratio_intersection_empty' };

  for (const group of slot.required_aspect_ratios ?? []) {
    for (const ratio of group.any_of) {
      if (!effective.includes(ratio)) {
        return { valid: false, violation: 'required_aspect_ratio_not_accepted', aspect_ratio: ratio };
      }
    }
  }
  return { valid: true, aspect_ratios: effective };
}

function resolveRatio(file, effective) {
  const measured = file.width / file.height;
  if (file.aspect_ratio !== undefined) {
    if (!effective.includes(file.aspect_ratio)) return { violation: 'aspect_ratio_not_accepted' };
    if (!matchesRatio(measured, ratioValue(file.aspect_ratio))) return { violation: 'aspect_ratio_metadata_mismatch' };
    return { aspect_ratio: file.aspect_ratio };
  }
  const matches = effective.filter(ratio => matchesRatio(measured, ratioValue(ratio)));
  if (matches.length === 0) return { violation: 'aspect_ratio_not_accepted' };
  if (matches.length > 1) return { violation: 'aspect_ratio_ambiguous' };
  return { aspect_ratio: matches[0] };
}

function meetsImageSize(file, sizes, pixelRatios) {
  if (file.asset_type !== 'image' || !sizes) return true;
  const ratios = file.pixel_ratio === undefined ? pixelRatios : pixelRatios.filter(r => r === file.pixel_ratio);
  return sizes.some(size => ratios.some(ratio =>
    file.width === size.width * ratio && file.height === size.height * ratio
  ));
}

/** Validate one asset and its alternates in a slot. */
function validateAsset(format, slot, asset, assetPath, effective) {
  const sizes = logicalSizes(format, slot);
  const pixelRatios = effectivePixelRatios(format, slot);
  const alternates = asset.aspect_alternates ?? [];

  if (!effective) {
    if (alternates.length > 0) return { valid: false, violation: 'aspect_alternates_not_accepted', path: assetPath };
    if (!meetsImageSize(asset, sizes, pixelRatios)) {
      return { valid: false, violation: 'image_dimensions_not_accepted', path: assetPath };
    }
    return { valid: true };
  }

  const files = [
    { file: asset, path: assetPath },
    ...alternates.map((file, index) => ({ file, path: `${assetPath}.aspect_alternates[${index}]` })),
  ];
  const resolved = [];
  for (const { file, path: filePath } of files) {
    const result = resolveRatio(file, effective);
    if (result.violation) return { valid: false, violation: result.violation, path: filePath };
    if (resolved.includes(result.aspect_ratio)) {
      return { valid: false, violation: 'aspect_ratio_duplicate', aspect_ratio: result.aspect_ratio, path: filePath };
    }
    if (!meetsImageSize(file, sizes, pixelRatios)) {
      return { valid: false, violation: 'image_dimensions_not_accepted', path: filePath };
    }
    resolved.push(result.aspect_ratio);
  }

  for (const group of slot.required_aspect_ratios ?? []) {
    if (!group.any_of.some(ratio => resolved.includes(ratio))) {
      return { valid: false, violation: 'required_aspect_ratio_missing', any_of: group.any_of, path: assetPath };
    }
  }

  return {
    valid: true,
    primary_aspect_ratio: resolved[0],
    aspect_ratios: effective.filter(ratio => resolved.includes(ratio)),
  };
}

/** Validate a cards slot: per-card coverage, then the carousel-wide sharing rules. */
function validateCarousel(format, slot, cards, effective) {
  const cardRatios = [];
  let primaryRatio;

  for (const [index, card] of cards.entries()) {
    const mediaPath = `${slot.asset_group_id}[${index}].media`;
    const result = validateAsset(format, slot, card.media, mediaPath, effective);
    if (!result.valid) return result;
    if (!effective) continue;
    if (primaryRatio === undefined) {
      primaryRatio = result.primary_aspect_ratio;
    } else if (result.primary_aspect_ratio !== primaryRatio) {
      return { valid: false, violation: 'carousel_primary_aspect_ratio_mismatch', path: mediaPath };
    }
    cardRatios.push(result.aspect_ratios);
  }

  if (!effective) return { valid: true };

  const servable = effective.filter(ratio => cardRatios.every(ratios => ratios.includes(ratio)));
  for (const group of slot.required_aspect_ratios ?? []) {
    if (!group.any_of.some(ratio => servable.includes(ratio))) {
      return { valid: false, violation: 'carousel_aspect_ratio_not_shared', any_of: group.any_of, path: slot.asset_group_id };
    }
  }
  return { valid: true, primary_aspect_ratio: primaryRatio, servable_aspect_ratios: servable };
}

/** Reference algorithm consumed independently by each SDK's own test suite. */
function validateAspectAlternates(vector) {
  const declaration = effectiveAspectRatios(vector.format, vector.slot);
  if (!declaration.valid) return declaration;
  if (!('value' in vector)) return declaration;
  if (vector.slot.asset_type === 'card') {
    return validateCarousel(vector.format, vector.slot, vector.value, declaration.aspect_ratios);
  }
  return validateAsset(vector.format, vector.slot, vector.value, vector.slot.asset_group_id, declaration.aspect_ratios);
}

test('vector ids are unique', () => {
  const ids = fixture.vectors.map(vector => vector.id);
  assert.equal(new Set(ids).size, ids.length);
});

for (const vector of fixture.vectors) {
  test(`canonical aspect alternates: ${vector.id}`, () => {
    assert.deepEqual(validateAspectAlternates(vector), vector.expected);
  });
}
