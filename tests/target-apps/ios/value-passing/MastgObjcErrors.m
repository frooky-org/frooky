#import <Foundation/Foundation.h>

// Objective-C methods that throw, catch or take variable arguments, which Swift code can't do. mastgTest() calls -run.
@interface MastgObjcErrors : NSObject
@end

@implementation MastgObjcErrors

// Throws an NSInvalidArgumentException for text that is no number.
- (NSInteger)parsePort:(NSString *)text
{
    NSInteger port = text.integerValue;
    if (port == 0)
    {
        [NSException raise:NSInvalidArgumentException format:@"'%@' is no port", text];
    }
    return port;
}

// Calls -parsePort: and catches what it throws.
- (NSInteger)portOrDefault:(NSString *)text
{
    @try
    {
        return [self parsePort:text];
    }
    @catch (NSException *exception)
    {
        return 443;
    }
}

// A method without a return value that throws.
- (void)requireToken:(NSString *)token
{
    if (token.length == 0)
    {
        @throw [NSException exceptionWithName:@"MastgTokenError" reason:@"no token" userInfo:nil];
    }
}

// Joins its texts, of which the last one is nil.
- (NSString *)join:(NSString *)first, ...
{
    NSMutableArray *texts = [NSMutableArray array];
    va_list arguments;
    va_start(arguments, first);
    for (NSString *text = first; text != nil; text = va_arg(arguments, NSString *))
    {
        [texts addObject:text];
    }
    va_end(arguments);
    return [texts componentsJoinedByString:@"-"];
}

- (NSString *)run
{
    [self join:@"frooky", @"joins", @"texts", nil];
    NSInteger valid = [self portOrDefault:@"8080"];
    NSInteger invalid = [self portOrDefault:@"not-a-port"];
    [self requireToken:@"frooky-token"];
    @try
    {
        [self requireToken:@""];
    }
    @catch (NSException *exception)
    {
        return [NSString stringWithFormat:@"%ld, %ld, %@", (long)valid, (long)invalid, exception.reason];
    }
    return @"nothing thrown";
}

@end
