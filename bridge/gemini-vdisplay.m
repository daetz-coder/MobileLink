#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <signal.h>
#import <unistd.h>

@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(NSUInteger)width height:(NSUInteger)height refreshRate:(CGFloat)refreshRate;
@end

@interface CGVirtualDisplaySettings : NSObject
@property (nonatomic) NSUInteger hiDPI;
@property (nonatomic, copy) NSArray<CGVirtualDisplayMode *> *modes;
@end

@interface CGVirtualDisplayDescriptor : NSObject
@property (nonatomic, copy) NSString *name;
@property (nonatomic) NSUInteger maxPixelsWide;
@property (nonatomic) NSUInteger maxPixelsHigh;
@property (nonatomic) CGSize sizeInMillimeters;
@property (nonatomic) uint32_t productID;
@property (nonatomic) uint32_t vendorID;
@property (nonatomic) uint32_t serialNum;
@property (nonatomic) dispatch_queue_t queue;
@end

@interface CGVirtualDisplay : NSObject
@property (nonatomic, readonly) CGDirectDisplayID displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

static volatile sig_atomic_t gStop = 0;
static void handleSignal(int sig) { (void)sig; gStop = 1; }

static void emitJSON(NSDictionary *payload) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    if (!data) return;
    NSMutableData *line = [data mutableCopy];
    [line appendBytes:"\n" length:1];
    [[NSFileHandle fileHandleWithStandardOutput] writeData:line];
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        signal(SIGTERM, handleSignal);
        signal(SIGINT, handleSignal);
        NSString *name = argc > 1 ? [NSString stringWithUTF8String:argv[1]] : @"MobileLink Gemini";
        Class displayClass = NSClassFromString(@"CGVirtualDisplay");
        Class descriptorClass = NSClassFromString(@"CGVirtualDisplayDescriptor");
        Class settingsClass = NSClassFromString(@"CGVirtualDisplaySettings");
        Class modeClass = NSClassFromString(@"CGVirtualDisplayMode");
        if (!displayClass || !descriptorClass || !settingsClass || !modeClass) {
            emitJSON(@{ @"type": @"error", @"message": @"CGVirtualDisplay 不可用" });
            return 1;
        }
        CGVirtualDisplayDescriptor *desc = [[descriptorClass alloc] init];
        desc.name = name;
        desc.maxPixelsWide = 1920;
        desc.maxPixelsHigh = 1080;
        desc.sizeInMillimeters = CGSizeMake(527, 296);
        desc.productID = 0x4D4C;
        desc.vendorID = 0x4D4C;
        desc.serialNum = 0x0001;
        desc.queue = dispatch_get_main_queue();

        CGVirtualDisplay *display = [[displayClass alloc] initWithDescriptor:desc];
        if (!display || display.displayID == kCGNullDirectDisplay) {
            emitJSON(@{ @"type": @"error", @"message": @"无法创建虚拟显示器" });
            return 1;
        }
        CGVirtualDisplayMode *mode = [[modeClass alloc] initWithWidth:1600 height:1000 refreshRate:60.0];
        CGVirtualDisplaySettings *settings = [[settingsClass alloc] init];
        settings.hiDPI = 0;
        settings.modes = @[ mode ];
        if (![display applySettings:settings]) {
            emitJSON(@{ @"type": @"error", @"message": @"无法应用虚拟显示器配置" });
            return 1;
        }
        emitJSON(@{ @"type": @"ready", @"name": name, @"displayId": @(display.displayID) });

        // Keep the virtual display alive until stdin closes or a termination signal arrives.
        dispatch_source_t stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(stdinSource, ^{
            char buf[64];
            ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
            if (n <= 0) {
                gStop = 1;
                CFRunLoopStop(CFRunLoopGetMain());
            }
        });
        dispatch_resume(stdinSource);

        while (!gStop) {
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.25, true);
        }
        (void)display;
    }
    return 0;
}
