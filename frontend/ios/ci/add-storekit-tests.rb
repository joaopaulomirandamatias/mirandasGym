# Generates a Simulator-only hosted XCTest target in the disposable CI checkout.
require 'xcodeproj'

project_path = File.expand_path('../App/App.xcodeproj', __dir__)
project = Xcodeproj::Project.open(project_path)
app = project.targets.find { |target| target.name == 'App' }
abort 'App target missing from App.xcodeproj' unless app

name = 'BudBoostStoreKitTests'
abort "#{name} already exists" if project.targets.any? { |target| target.name == name }

directory = 'StoreKitQATests'
source = 'BuddyAppleStoreTests.swift'
fixture = 'BuddyStoreKitQA.storekit'
[source, fixture].each do |file|
  abort "Missing StoreKit QA file: #{file}" unless File.file?(File.join(File.dirname(project_path), directory, file))
end

group = project.main_group.new_group(directory, directory)
tests = project.new_target(:unit_test_bundle, name, :ios, '15.5')
tests.add_dependency(app)
tests.source_build_phase.add_file_reference(group.new_file(source))
tests.resources_build_phase.add_file_reference(group.new_file(fixture))
tests.build_configurations.each do |config|
  config.build_settings.merge!(
    'PRODUCT_BUNDLE_IDENTIFIER' => 'com.mirandastech.budboost.storekit-qa-tests',
    'PRODUCT_NAME' => '$(TARGET_NAME)',
    'GENERATE_INFOPLIST_FILE' => 'YES',
    'SUPPORTED_PLATFORMS' => 'iphonesimulator',
    'SWIFT_VERSION' => '5.0',
    'TARGETED_DEVICE_FAMILY' => '1,2',
    'TEST_HOST' => '$(BUILT_PRODUCTS_DIR)/BudBoost.app/BudBoost',
    'BUNDLE_LOADER' => '$(TEST_HOST)',
    'FRAMEWORK_SEARCH_PATHS' => ['$(inherited)', '$(BUILT_PRODUCTS_DIR)/Capacitor', '$(BUILT_PRODUCTS_DIR)/CapacitorCordova'],
    'LD_RUNPATH_SEARCH_PATHS' => ['$(inherited)', '@executable_path/Frameworks', '@loader_path/Frameworks'],
    'OTHER_LDFLAGS' => ['$(inherited)', '-framework', 'Capacitor']
  )
end
project.save

scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(app)
scheme.set_launch_target(app)
scheme.add_test_target(tests)
scheme.test_action.build_configuration = 'Debug'
scheme.save_as(project_path, name, true)
puts "Added #{name} for local StoreKit testing"
