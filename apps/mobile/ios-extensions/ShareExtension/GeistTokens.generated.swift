import SwiftUI
import UIKit

enum GeistTokens {
  static let sourceHash = "769c07cbb2b16d5561f8f9f46235086439ff311e3bfe137653c73ca1c53a30fe"

  static let radiusSmall: CGFloat = 6
  static let radiusMedium: CGFloat = 12
  static let radiusLarge: CGFloat = 12
  static let spacingUnit: CGFloat = 4
  static let controlHeightSm: CGFloat = 32
  static let controlHeightMd: CGFloat = 36
  static let controlHeightLg: CGFloat = 40

  private static func dynamicColor(
    lightRed: CGFloat,
    lightGreen: CGFloat,
    lightBlue: CGFloat,
    lightAlpha: CGFloat,
    darkRed: CGFloat,
    darkGreen: CGFloat,
    darkBlue: CGFloat,
    darkAlpha: CGFloat
  ) -> UIColor {
    UIColor { traits in
      if traits.userInterfaceStyle == .dark {
        return UIColor(red: darkRed, green: darkGreen, blue: darkBlue, alpha: darkAlpha)
      }
      return UIColor(red: lightRed, green: lightGreen, blue: lightBlue, alpha: lightAlpha)
    }
  }

  static let uiBackground: UIColor = dynamicColor(
    lightRed: 1.0000,
    lightGreen: 1.0000,
    lightBlue: 1.0000,
    lightAlpha: 1.0000,
    darkRed: 0.0392,
    darkGreen: 0.0392,
    darkBlue: 0.0392,
    darkAlpha: 1.0000
  )
  static let background: Color = Color(uiColor: uiBackground)
  static let uiSurface: UIColor = dynamicColor(
    lightRed: 0.9804,
    lightGreen: 0.9804,
    lightBlue: 0.9804,
    lightAlpha: 1.0000,
    darkRed: 0.0000,
    darkGreen: 0.0000,
    darkBlue: 0.0000,
    darkAlpha: 1.0000
  )
  static let surface: Color = Color(uiColor: uiSurface)
  static let uiSurfaceRaised: UIColor = dynamicColor(
    lightRed: 0.9490,
    lightGreen: 0.9490,
    lightBlue: 0.9490,
    lightAlpha: 1.0000,
    darkRed: 0.1020,
    darkGreen: 0.1020,
    darkBlue: 0.1020,
    darkAlpha: 1.0000
  )
  static let surfaceRaised: Color = Color(uiColor: uiSurfaceRaised)
  static let uiBorder: UIColor = dynamicColor(
    lightRed: 0.0000,
    lightGreen: 0.0000,
    lightBlue: 0.0000,
    lightAlpha: 0.0800,
    darkRed: 1.0000,
    darkGreen: 1.0000,
    darkBlue: 1.0000,
    darkAlpha: 0.1400
  )
  static let border: Color = Color(uiColor: uiBorder)
  static let uiSeparator: UIColor = dynamicColor(
    lightRed: 0.0000,
    lightGreen: 0.0000,
    lightBlue: 0.0000,
    lightAlpha: 0.0600,
    darkRed: 1.0000,
    darkGreen: 1.0000,
    darkBlue: 1.0000,
    darkAlpha: 0.0900
  )
  static let separator: Color = Color(uiColor: uiSeparator)
  static let uiText: UIColor = dynamicColor(
    lightRed: 0.0902,
    lightGreen: 0.0902,
    lightBlue: 0.0902,
    lightAlpha: 1.0000,
    darkRed: 0.9294,
    darkGreen: 0.9294,
    darkBlue: 0.9294,
    darkAlpha: 1.0000
  )
  static let text: Color = Color(uiColor: uiText)
  static let uiTextMuted: UIColor = dynamicColor(
    lightRed: 0.3020,
    lightGreen: 0.3020,
    lightBlue: 0.3020,
    lightAlpha: 1.0000,
    darkRed: 0.6314,
    darkGreen: 0.6314,
    darkBlue: 0.6314,
    darkAlpha: 1.0000
  )
  static let textMuted: Color = Color(uiColor: uiTextMuted)
  static let uiTextFaint: UIColor = dynamicColor(
    lightRed: 0.5608,
    lightGreen: 0.5608,
    lightBlue: 0.5608,
    lightAlpha: 1.0000,
    darkRed: 0.5608,
    darkGreen: 0.5608,
    darkBlue: 0.5608,
    darkAlpha: 1.0000
  )
  static let textFaint: Color = Color(uiColor: uiTextFaint)
  static let uiAccent: UIColor = dynamicColor(
    lightRed: 0.0000,
    lightGreen: 0.4471,
    lightBlue: 0.9608,
    lightAlpha: 1.0000,
    darkRed: 0.0000,
    darkGreen: 0.4471,
    darkBlue: 0.9608,
    darkAlpha: 1.0000
  )
  static let accent: Color = Color(uiColor: uiAccent)
  static let uiOnAccent: UIColor = dynamicColor(
    lightRed: 1.0000,
    lightGreen: 1.0000,
    lightBlue: 1.0000,
    lightAlpha: 1.0000,
    darkRed: 0.0392,
    darkGreen: 0.0392,
    darkBlue: 0.0392,
    darkAlpha: 1.0000
  )
  static let onAccent: Color = Color(uiColor: uiOnAccent)
  static let uiDanger: UIColor = dynamicColor(
    lightRed: 0.7961,
    lightGreen: 0.1647,
    lightBlue: 0.1843,
    lightAlpha: 1.0000,
    darkRed: 1.0000,
    darkGreen: 0.3804,
    darkBlue: 0.4000,
    darkAlpha: 1.0000
  )
  static let danger: Color = Color(uiColor: uiDanger)
  static let uiWarning: UIColor = dynamicColor(
    lightRed: 0.6392,
    lightGreen: 0.3216,
    lightBlue: 0.0000,
    lightAlpha: 1.0000,
    darkRed: 0.9608,
    darkGreen: 0.7098,
    darkBlue: 0.2392,
    darkAlpha: 1.0000
  )
  static let warning: Color = Color(uiColor: uiWarning)
  static let uiSuccess: UIColor = dynamicColor(
    lightRed: 0.1843,
    lightGreen: 0.4588,
    lightBlue: 0.2314,
    lightAlpha: 1.0000,
    darkRed: 0.3843,
    darkGreen: 0.7529,
    darkBlue: 0.4510,
    darkAlpha: 1.0000
  )
  static let success: Color = Color(uiColor: uiSuccess)
  static let uiFocus: UIColor = dynamicColor(
    lightRed: 0.0000,
    lightGreen: 0.4471,
    lightBlue: 0.9608,
    lightAlpha: 1.0000,
    darkRed: 0.3216,
    darkGreen: 0.6588,
    darkBlue: 1.0000,
    darkAlpha: 1.0000
  )
  static let focus: Color = Color(uiColor: uiFocus)
  static let uiScrim: UIColor = dynamicColor(
    lightRed: 0.0000,
    lightGreen: 0.0000,
    lightBlue: 0.0000,
    lightAlpha: 0.4500,
    darkRed: 0.0000,
    darkGreen: 0.0000,
    darkBlue: 0.0000,
    darkAlpha: 0.7200
  )
  static let scrim: Color = Color(uiColor: uiScrim)
}
