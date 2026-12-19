function parseLocation(body) {
  const { latitude, longitude, accuracy } = body;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  if (accuracy !== undefined && accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000)) return null;
  return {
    latitude,
    longitude,
    accuracyMeters: accuracy ?? null
  };
}

module.exports = { parseLocation };
