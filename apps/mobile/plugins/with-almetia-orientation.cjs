const { withInfoPlist } = require("expo/config-plugins");

const IPHONE_PORTRAIT_ORIENTATIONS = ["UIInterfaceOrientationPortrait"];
const IPAD_ALL_ORIENTATIONS = [
  "UIInterfaceOrientationPortrait",
  "UIInterfaceOrientationPortraitUpsideDown",
  "UIInterfaceOrientationLandscapeLeft",
  "UIInterfaceOrientationLandscapeRight",
];

function applyAlmetiaOrientationPlist(infoPlist = {}) {
  return {
    ...infoPlist,
    UISupportedInterfaceOrientations: [...IPHONE_PORTRAIT_ORIENTATIONS],
    "UISupportedInterfaceOrientations~ipad": [...IPAD_ALL_ORIENTATIONS],
  };
}

function withAlmetiaOrientation(config) {
  return withInfoPlist(config, (modConfig) => {
    modConfig.modResults = applyAlmetiaOrientationPlist(modConfig.modResults);
    return modConfig;
  });
}

module.exports = withAlmetiaOrientation;
module.exports.IPHONE_PORTRAIT_ORIENTATIONS = IPHONE_PORTRAIT_ORIENTATIONS;
module.exports.IPAD_ALL_ORIENTATIONS = IPAD_ALL_ORIENTATIONS;
module.exports.applyAlmetiaOrientationPlist = applyAlmetiaOrientationPlist;
