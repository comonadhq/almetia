const { withEntitlementsPlist } = require("expo/config-plugins");

module.exports = function withDeduplicatedAppGroups(config) {
  return withEntitlementsPlist(config, (modConfig) => {
    const groups =
      modConfig.modResults["com.apple.security.application-groups"];
    if (Array.isArray(groups)) {
      modConfig.modResults["com.apple.security.application-groups"] = [
        ...new Set(groups),
      ];
    }
    return modConfig;
  });
};
