Pod::Spec.new do |s|
  s.name           = 'AlmetiaAppGroup'
  s.version        = '0.1.0'
  s.summary        = 'Thin iOS App Group atomic file queue module for Almetia Share Extension'
  s.description    = 'Reads, atomically writes, quarantines, and wipes Space-tagged Share Extension files in group.com.almetia.shared.'
  s.author         = 'Almetia'
  s.homepage       = 'https://almetia.com'
  s.platforms      = { :ios => '16.0' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,mm,swift}"
end
