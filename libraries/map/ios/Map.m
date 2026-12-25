// Maps with MapKit. Wire formats: map.blood.
#import "PhoneEmbeds.h"
#import <MapKit/MapKit.h>

typedef struct { CLLocationCoordinate2D at; double zoom; } Camera;

static BOOL sameCamera(Camera a, Camera b) {
    return fabs(a.at.latitude - b.at.latitude) < 1e-6 && fabs(a.at.longitude - b.at.longitude) < 1e-6 && fabs(a.zoom - b.zoom) < 0.01;
}

static UIColor *colorOf(id rgb) {
    NSUInteger c = [rgb unsignedIntegerValue];
    return [UIColor colorWithRed:((c >> 16) & 255) / 255.0 green:((c >> 8) & 255) / 255.0 blue:(c & 255) / 255.0 alpha:1];
}

static CLLocationCoordinate2D placeOf(NSDictionary *at) {
    return CLLocationCoordinate2DMake([at[@"latitude"] doubleValue], [at[@"longitude"] doubleValue]);
}

static NSString *text(double number) { return @(number).stringValue; }

@interface VenulePin : MKPointAnnotation
@property(nonatomic) NSDictionary *marker;
@end
@implementation VenulePin
@end

@interface VenuleMapLine : MKPolyline
@property(nonatomic) NSDictionary *line;
@end
@implementation VenuleMapLine
@end

@interface VenuleMapArea : MKPolygon
@property(nonatomic) NSDictionary *area;
@end
@implementation VenuleMapArea
@end

/// The canvas of the app, which can be given a finger that a view on it had: see ios/VenuleViewController.m.
@protocol VenuleDragged
- (void)dragged:(UIGestureRecognizerState)state at:(CGPoint)point;
@end

@interface VenuleMap : UIView <MKMapViewDelegate, UIGestureRecognizerDelegate>
@property(nonatomic) PhoneCall *call;
@end

@implementation VenuleMap {
    MKMapView *_map;
    NSArray<UIStackView *> *_corners; // As in `Corner`.
    NSDictionary *_looks;
    NSMutableDictionary<NSDictionary *, VenulePin *> *_pins;
    NSArray *_lines, *_areas;
    UITapGestureRecognizer *_tap;
    UIPanGestureRecognizer *_drag; // One finger that scrolls the page.
    Camera _camera; // Where it is, or is going,
    Camera _told;   // and where the app thinks it is.
    NSArray<NSString *> *_fit; // What to show as soon as there is a size.
    CGSize _size;
    BOOL _ready, _byFinger, _seen;
    CLLocation *_here;
    NSUInteger _loads; // Counts what MapKit says about loading.
}

- (instancetype)initWithCall:(PhoneCall *)call {
    self = [super initWithFrame:CGRectZero];
    if (!self) return nil;
    _call = call;
    _seen = YES;
    _pins = [NSMutableDictionary dictionary];
    _camera = _told = (Camera){ CLLocationCoordinate2DMake([call arg:1].doubleValue, [call arg:2].doubleValue), [call arg:3].doubleValue };
    _map = [[MKMapView alloc] initWithFrame:CGRectZero];
    _map.delegate = self;
    _map.rotateEnabled = NO; // North is up on both phones.
    _map.pitchEnabled = NO;
    _map.insetsLayoutMarginsFromSafeArea = NO; // The middle is the middle, wherever the map is on the screen.
    [_map registerClass:MKMarkerAnnotationView.class forAnnotationViewWithReuseIdentifier:@"pin"];
    [self addSubview:_map];

    _tap = [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(tapped:)];
    _tap.delegate = self;
    [_map addGestureRecognizer:_tap];
    _drag = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(drag:)];
    _drag.maximumNumberOfTouches = 1;
    _drag.enabled = NO;
    [self addGestureRecognizer:_drag];
    [self eachRecognizerIn:_map do:^(UIGestureRecognizer *one) {
        if (one != self->_tap && [one isKindOfClass:UITapGestureRecognizer.class] && ((UITapGestureRecognizer *)one).numberOfTapsRequired == 2)
            [self->_tap requireGestureRecognizerToFail:one];
    }];

    NSMutableArray *corners = [NSMutableArray array];
    for (int i = 0; i < 4; i++) {
        UIStackView *corner = [[UIStackView alloc] init];
        corner.axis = UILayoutConstraintAxisVertical;
        corner.spacing = 8;
        corner.alignment = i % 2 ? UIStackViewAlignmentTrailing : UIStackViewAlignmentLeading;
        corner.translatesAutoresizingMaskIntoConstraints = NO;
        [self addSubview:corner];
        // Not over whom the map is from, at the bottom. Not leading and trailing: the app says left and right.
        [NSLayoutConstraint activateConstraints:@[
            i < 2 ? [corner.topAnchor constraintEqualToAnchor:self.topAnchor constant:12] : [corner.bottomAnchor constraintEqualToAnchor:self.bottomAnchor constant:-36],
            i % 2 ? [corner.rightAnchor constraintEqualToAnchor:self.rightAnchor constant:-12] : [corner.leftAnchor constraintEqualToAnchor:self.leftAnchor constant:12],
        ]];
        corner.semanticContentAttribute = UISemanticContentAttributeForceLeftToRight;
        [corners addObject:corner];
    }
    _corners = corners;
    // Someone may just have answered whether the app may know where the phone is.
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(followAgain) name:UIApplicationDidBecomeActiveNotification object:nil];
    return self;
}

- (void)eachRecognizerIn:(UIView *)view do:(void (^)(UIGestureRecognizer *one))work {
    for (UIGestureRecognizer *one in view.gestureRecognizers) work(one);
    for (UIView *inner in view.subviews) if (![inner isKindOfClass:MKAnnotationView.class]) [self eachRecognizerIn:inner do:work];
}

- (void)layoutSubviews {
    [super layoutSubviews];
    if (CGSizeEqualToSize(_size, self.bounds.size)) return;
    BOOL first = CGSizeEqualToSize(_size, CGSizeZero);
    _size = CGSizeZero; // What the map says while its size changes isn't where anybody moved it.
    _map.frame = self.bounds;
    if (self.bounds.size.width < 1 || self.bounds.size.height < 1) return;
    _size = self.bounds.size;
    [self go:_camera animated:NO];
    if (first && !_ready) {
        _ready = YES;
        [_call sendValues:@[@"ready"] body:nil];
    }
    if (_fit) [self fit:_fit];
}

// ---- Where it is ----

- (void)go:(Camera)to animated:(BOOL)animated {
    _camera = to;
    if (_size.width < 1) return;
    MKMapPoint middle = MKMapPointForCoordinate(to.at);
    double width = MKMapSizeWorld.width * _size.width / (512 * pow(2, to.zoom)), height = width * _size.height / _size.width;
    [_map setVisibleMapRect:MKMapRectMake(middle.x - width / 2, middle.y - height / 2, width, height) animated:animated && _seen];
}

- (void)moveTo:(Camera)to {
    if (sameCamera(to, _camera) || !CLLocationCoordinate2DIsValid(to.at)) return;
    [self go:to animated:YES];
}

/// `args` are the margin and then the places, as in `map.fit` after the slot.
- (void)fit:(NSArray<NSString *> *)args {
    if (_size.width < 1) { _fit = args; return; }
    _fit = nil;
    MKMapRect all = MKMapRectNull;
    for (NSUInteger i = 1; i + 1 < args.count; i += 2) {
        MKMapPoint at = MKMapPointForCoordinate(CLLocationCoordinate2DMake(args[i].doubleValue, args[i + 1].doubleValue));
        all = MKMapRectUnion(all, MKMapRectMake(at.x, at.y, 0, 0));
    }
    if (MKMapRectIsNull(all)) return;
    if (all.size.width < 1 && all.size.height < 1) { // One place, which has no size to fit.
        [self moveTo:(Camera){ MKCoordinateForMapPoint(all.origin), 15 }];
        return;
    }
    CGFloat margin = MIN(args[0].doubleValue, MIN(_size.width, _size.height) / 3);
    [_map setVisibleMapRect:all edgePadding:UIEdgeInsetsMake(margin, margin, margin, margin) animated:_seen];
}

- (void)mapView:(MKMapView *)map regionWillChangeAnimated:(BOOL)animated {
    (void)map; (void)animated;
    _byFinger = NO;
    [self eachRecognizerIn:_map do:^(UIGestureRecognizer *one) {
        if (one != self->_tap && (one.state == UIGestureRecognizerStateBegan || one.state == UIGestureRecognizerStateChanged || one.state == UIGestureRecognizerStateEnded))
            self->_byFinger = YES;
    }];
}

- (void)mapView:(MKMapView *)map regionDidChangeAnimated:(BOOL)animated {
    (void)animated;
    if (_size.width < 1 || !_ready) return;
    MKMapRect seen = map.visibleMapRect;
    Camera now = { map.centerCoordinate, log2(MKMapSizeWorld.width * _size.width / (seen.size.width * 512)) };
    _camera = now;
    if (sameCamera(now, _told)) return;
    _told = now;
    CLLocationCoordinate2D southWest = MKCoordinateForMapPoint(MKMapPointMake(MKMapRectGetMinX(seen), MKMapRectGetMaxY(seen)));
    CLLocationCoordinate2D northEast = MKCoordinateForMapPoint(MKMapPointMake(MKMapRectGetMaxX(seen), MKMapRectGetMinY(seen)));
    [_call sendValues:@[@"moved", text(now.at.latitude), text(now.at.longitude), text(now.zoom), text(southWest.latitude), text(southWest.longitude),
                        text(northEast.latitude), text(northEast.longitude), _byFinger ? @"true" : @"false"] body:nil];
}

/// MapKit also says so when a piece of the map didn't come at first. It tries again by itself, so only a map that
/// still hasn't loaded after a while is one that failed.
- (void)mapViewDidFailLoadingMap:(MKMapView *)map withError:(NSError *)error {
    (void)map;
    NSUInteger load = ++_loads;
    NSString *why = error.localizedDescription;
    __weak VenuleMap *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        VenuleMap *view = weakSelf;
        if (view && view->_loads == load) [view.call sendValues:@[@"failed", why] body:nil];
    });
}

- (void)mapViewDidFinishLoadingMap:(MKMapView *)map {
    (void)map;
    _loads++;
}

// ---- What is on it ----

- (void)look:(NSDictionary *)looks {
    if ([looks isEqual:_looks]) return;
    BOOL sameButtons = [looks[@"buttons"] isEqual:_looks[@"buttons"]];
    _looks = looks;
    self.overrideUserInterfaceStyle = [looks[@"dark"] boolValue] ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
    BOOL inPage = [looks[@"in_page"] boolValue];
    _drag.enabled = inPage;
    [self eachRecognizerIn:_map do:^(UIGestureRecognizer *one) {
        if ([one isKindOfClass:UIPanGestureRecognizer.class]) ((UIPanGestureRecognizer *)one).minimumNumberOfTouches = inPage ? 2 : 1;
    }];
    [self follow];
    if (sameButtons) return;
    for (UIStackView *corner in _corners) for (UIView *old in corner.arrangedSubviews) [old removeFromSuperview];
    for (NSDictionary *button in looks[@"buttons"]) {
        UIButtonConfiguration *look = UIButtonConfiguration.filledButtonConfiguration;
        look.title = button[@"label"];
        look.baseBackgroundColor = UIColor.secondarySystemBackgroundColor;
        look.baseForegroundColor = UIColor.labelColor;
        look.cornerStyle = UIButtonConfigurationCornerStyleCapsule;
        __weak VenuleMap *weakSelf = self;
        NSString *name = button[@"id"];
        UIButton *made = [UIButton buttonWithConfiguration:look primaryAction:[UIAction actionWithHandler:^(UIAction *action) {
            (void)action;
            [weakSelf.call sendValues:@[@"button", name] body:nil];
        }]];
        made.layer.shadowOpacity = 0.25f;
        made.layer.shadowRadius = 4;
        made.layer.shadowOffset = CGSizeMake(0, 1);
        [made.heightAnchor constraintGreaterThanOrEqualToConstant:44].active = YES;
        [made.widthAnchor constraintGreaterThanOrEqualToConstant:44].active = YES;
        NSUInteger corner = [@[@"TopLeft", @"TopRight", @"BottomLeft", @"BottomRight"] indexOfObject:button[@"corner"]];
        [_corners[corner == NSNotFound ? 1 : corner] addArrangedSubview:made];
    }
}

- (void)show:(NSDictionary *)shapes {
    // Markers that stay aren't touched, so they don't blink.
    NSMutableDictionary<NSDictionary *, VenulePin *> *pins = [NSMutableDictionary dictionary];
    NSMutableArray<VenulePin *> *added = [NSMutableArray array];
    for (NSDictionary *marker in shapes[@"markers"]) {
        VenulePin *pin = _pins[marker];
        if (!pin && !pins[marker]) {
            pin = [[VenulePin alloc] init];
            pin.marker = marker;
            pin.coordinate = placeOf(marker[@"at"]);
            pin.title = [marker[@"title"] length] ? marker[@"title"] : nil;
            [added addObject:pin];
        }
        if (pin) pins[marker] = pin;
        [_pins removeObjectForKey:marker];
    }
    [_map removeAnnotations:_pins.allValues];
    [_map addAnnotations:added];
    _pins = pins;
    if ([shapes[@"lines"] isEqual:_lines] && [shapes[@"areas"] isEqual:_areas]) return;
    _lines = shapes[@"lines"];
    _areas = shapes[@"areas"];
    [_map removeOverlays:_map.overlays];
    for (NSDictionary *area in _areas) [self drawPoints:area[@"points"] with:^(CLLocationCoordinate2D *points, NSUInteger count) {
        VenuleMapArea *made = [VenuleMapArea polygonWithCoordinates:points count:count];
        made.area = area;
        [self->_map addOverlay:made];
    }];
    for (NSDictionary *line in _lines) [self drawPoints:line[@"points"] with:^(CLLocationCoordinate2D *points, NSUInteger count) {
        VenuleMapLine *made = [VenuleMapLine polylineWithCoordinates:points count:count];
        made.line = line;
        [self->_map addOverlay:made];
    }];
}

- (void)drawPoints:(NSArray<NSDictionary *> *)points with:(void (^)(CLLocationCoordinate2D *points, NSUInteger count))draw {
    if (points.count < 2) return;
    NSMutableData *all = [NSMutableData dataWithLength:points.count * sizeof(CLLocationCoordinate2D)];
    CLLocationCoordinate2D *at = all.mutableBytes;
    for (NSUInteger i = 0; i < points.count; i++) at[i] = placeOf(points[i]);
    draw(at, points.count);
}

- (MKOverlayRenderer *)mapView:(MKMapView *)map rendererForOverlay:(id<MKOverlay>)overlay {
    (void)map;
    if ([overlay isKindOfClass:VenuleMapLine.class]) {
        VenuleMapLine *line = (VenuleMapLine *)overlay;
        MKPolylineRenderer *drawn = [[MKPolylineRenderer alloc] initWithPolyline:line];
        drawn.strokeColor = colorOf(line.line[@"color"]);
        drawn.lineWidth = [line.line[@"width"] doubleValue];
        return drawn;
    }
    if (![overlay isKindOfClass:VenuleMapArea.class]) return [[MKOverlayRenderer alloc] initWithOverlay:overlay];
    VenuleMapArea *area = (VenuleMapArea *)overlay;
    MKPolygonRenderer *drawn = [[MKPolygonRenderer alloc] initWithPolygon:area];
    drawn.strokeColor = colorOf(area.area[@"color"]);
    drawn.fillColor = [drawn.strokeColor colorWithAlphaComponent:0.2];
    drawn.lineWidth = [area.area[@"width"] doubleValue];
    return drawn;
}

- (MKAnnotationView *)mapView:(MKMapView *)map viewForAnnotation:(id<MKAnnotation>)annotation {
    if (![annotation isKindOfClass:VenulePin.class]) return nil; // Where the phone is looks as it does everywhere.
    MKMarkerAnnotationView *view = (MKMarkerAnnotationView *)[map dequeueReusableAnnotationViewWithIdentifier:@"pin" forAnnotation:annotation];
    view.markerTintColor = colorOf(((VenulePin *)annotation).marker[@"color"]);
    view.displayPriority = MKFeatureDisplayPriorityRequired; // Two near each other are both there.
    view.canShowCallout = NO;
    return view;
}

- (void)mapView:(MKMapView *)map didSelectAnnotationView:(MKAnnotationView *)view {
    if (![view.annotation isKindOfClass:VenulePin.class]) return;
    [_call sendValues:@[@"marker", ((VenulePin *)view.annotation).marker[@"id"]] body:nil];
    [map deselectAnnotation:view.annotation animated:NO]; // So that it can be tapped again.
}

// ---- Fingers ----

// A finger on the map is the map's. Views pass on what they don't use, and the app would take hold of it, too: then
// it wouldn't listen to `drag`, and be told that its finger is gone.
- (void)touchesBegan:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { (void)touches; (void)event; }
- (void)touchesMoved:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { (void)touches; (void)event; }
- (void)touchesEnded:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { (void)touches; (void)event; }
- (void)touchesCancelled:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { (void)touches; (void)event; }

- (BOOL)gestureRecognizer:(UIGestureRecognizer *)recognizer shouldReceiveTouch:(UITouch *)touch {
    (void)recognizer;
    for (UIView *view = touch.view; view && view != _map; view = view.superview) if ([view isKindOfClass:MKAnnotationView.class]) return NO;
    return YES;
}
- (BOOL)gestureRecognizer:(UIGestureRecognizer *)recognizer shouldRecognizeSimultaneouslyWithGestureRecognizer:(UIGestureRecognizer *)other {
    (void)other;
    return recognizer == _tap;
}

- (void)tapped:(UITapGestureRecognizer *)tap {
    CLLocationCoordinate2D at = [_map convertPoint:[tap locationInView:_map] toCoordinateFromView:_map];
    [_call sendValues:@[@"tapped", text(at.latitude), text(at.longitude)] body:nil];
}

- (void)drag:(UIPanGestureRecognizer *)drag {
    UIView *canvas = _call.canvas;
    if (![canvas respondsToSelector:@selector(dragged:at:)]) return;
    CGPoint at = [drag locationInView:canvas];
    if (drag.state == UIGestureRecognizerStateBegan) {
        CGPoint by = [drag translationInView:canvas];
        [(id<VenuleDragged>)canvas dragged:UIGestureRecognizerStateBegan at:CGPointMake(at.x - by.x, at.y - by.y)];
        [(id<VenuleDragged>)canvas dragged:UIGestureRecognizerStateChanged at:at];
    } else [(id<VenuleDragged>)canvas dragged:drag.state at:at];
}

// ---- Where the phone is ----

- (void)follow {
    BOOL on = _seen && [_looks[@"me"] boolValue];
    if (_map.showsUserLocation != on) _map.showsUserLocation = on;
}

- (void)followAgain {
    if (_here || !_map.showsUserLocation) return;
    _map.showsUserLocation = NO;
    [self follow];
}

- (void)mapView:(MKMapView *)map didUpdateUserLocation:(MKUserLocation *)me {
    (void)map;
    CLLocation *at = me.location;
    if (!at || at.horizontalAccuracy < 0 || (_here && [at distanceFromLocation:_here] < 1 && fabs(at.horizontalAccuracy - _here.horizontalAccuracy) < 1)) return;
    _here = at;
    [_call sendValues:@[@"here", text(at.coordinate.latitude), text(at.coordinate.longitude), text(at.horizontalAccuracy)] body:nil];
}

- (void)seen:(BOOL)on {
    _seen = on;
    [self follow];
}

- (void)close {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    _map.showsUserLocation = NO;
    _map.delegate = nil;
    [_map removeFromSuperview];
}
@end

static NSMapTable<NSNumber *, VenuleMap *> *openMaps(void) {
    static NSMapTable<NSNumber *, VenuleMap *> *maps;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ maps = [NSMapTable strongToWeakObjectsMapTable]; });
    return maps;
}

static NSDictionary *bodyOf(PhoneCall *call) {
    id read = [NSJSONSerialization JSONObjectWithData:call.body options:0 error:NULL];
    return [read isKindOfClass:NSDictionary.class] ? read : @{};
}

/// Registers a service that does something with the map in the slot, and doesn't answer.
static void withMap(NSString *name, void (^work)(PhoneCall *call, VenuleMap *map)) {
    PhoneRegister(name, ^(PhoneCall *call) {
        VenuleMap *map = [openMaps() objectForKey:@([call arg:0].intValue)];
        if (map) work(call, map); else [call failWithReason:@"no map"];
    });
}

__attribute__((constructor)) static void registerMaps(void) {
    PhoneRegister(@"map.open", ^(PhoneCall *call) {
        NSNumber *slot = @([call arg:0].intValue);
        VenuleMap *map = [[VenuleMap alloc] initWithCall:call];
        [map look:bodyOf(call)];
        __weak VenuleMap *shown = map;
        PhoneShowEmbed(call, map, nil, ^(BOOL on) { [shown seen:on]; }, ^{
            [map close];
            if ([openMaps() objectForKey:slot] == map) [openMaps() removeObjectForKey:slot];
        });
        [openMaps() setObject:map forKey:slot];
    });
    withMap(@"map.set", ^(PhoneCall *call, VenuleMap *map) { [map look:bodyOf(call)]; });
    withMap(@"map.show", ^(PhoneCall *call, VenuleMap *map) { [map show:bodyOf(call)]; });
    withMap(@"map.move", ^(PhoneCall *call, VenuleMap *map) {
        [map moveTo:(Camera){ CLLocationCoordinate2DMake([call arg:1].doubleValue, [call arg:2].doubleValue), [call arg:3].doubleValue }];
    });
    withMap(@"map.fit", ^(PhoneCall *call, VenuleMap *map) {
        if (call.args.count > 3) [map fit:[call.args subarrayWithRange:NSMakeRange(1, call.args.count - 1)]];
    });
}
