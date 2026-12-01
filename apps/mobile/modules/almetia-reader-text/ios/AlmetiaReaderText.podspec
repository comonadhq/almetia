Pod::Spec.new do |s|
  s.name           = 'AlmetiaReaderText'
  s.version        = '0.1.0'
  s.summary        = 'Native iOS UITextView reader surface with exact UTF-16 NSRange selection anchors'
  s.description    = 'Renders projected Almetia reader plainText inside a selectable UITextView with native Highlight actions.'
  s.license        = 'UNLICENSED'
  s.author         = 'Almetia'
  s.homepage       = 'https://almetia.com'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
