Pod::Spec.new do |s|
  s.name            = 'ProvianMailboxBackground'
  s.version         = '1.0.0'
  s.summary         = 'System-scheduled processing for the Provian mailbox'
  s.author          = 'Provian'
  s.homepage        = 'https://provian.ai'
  s.source          = { git: '' }
  s.platforms       = { :ios => '15.1' }
  s.static_framework = true
  s.source_files    = '*.swift'
  s.dependency 'ExpoModulesCore'
end
