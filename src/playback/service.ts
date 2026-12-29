/**
 * Typed subset of the MyGeotab Map Add-In `service` object
 * (https://developers.geotab.com/myGeotab/addIns/mapAddIns/), as used by the
 * Camera Playback panel on the Trips History page.
 */
export interface ILocation {
  lat: number;
  lng: number;
}
export interface ICoordinate {
  x: number;
  y: number;
}
export type TPosition = ILocation | ICoordinate;

export interface ICanvasMarkerAttributes {
  height?: number;
  width?: number;
  dx?: number;
  dy?: number;
  coords?: TPosition;
  href?: string;
}
export interface ICanvasElement<T> {
  change(attrs: T): ICanvasElement<T>;
  remove(): void;
  isRemoved(): boolean;
  attach(event: "click" | "over" | "out", handler: (data: ICoordinate) => void): ICanvasElement<T>;
  detach(event: "click" | "over" | "out", handler?: (data: ICoordinate) => void): ICanvasElement<T>;
}
export interface ITooltip {
  main?: string;
  secondary?: string[];
  additional?: string[];
}
export interface IMapBounds {
  sw: ILocation;
  ne: ILocation;
}
type Handler = (data: any) => void;

export interface IMapAddInService {
  api: {
    call(method: string, params: object): Promise<any>;
    multiCall(calls: Array<[string, object]>): Promise<any[]>;
    getSession(): Promise<{ database: string; userName: string; sessionId: string; domain: string }>;
  };
  canvas: {
    marker(coords: TPosition, width: number, height: number, source: string | ArrayBuffer, zIndex: number): ICanvasElement<ICanvasMarkerAttributes>;
    clear(): void;
  };
  events: { attach(eventName: string, handler: Handler): void; detach(eventName: string, handler?: Handler): void };
  map: {
    setBounds(bounds: IMapBounds): Promise<boolean>;
    getBounds(): Promise<IMapBounds>;
    attach(eventName: string, handler: Handler): void;
    detach(eventName: string, handler?: Handler): void;
  };
  tooltip: { showAt(position: TPosition, pattern: ITooltip, sequence: number): void; hide(): void };
  localStorage: { set(key: string, value: string): Promise<boolean>; get(key: string): Promise<string>; remove(key: string): Promise<boolean> };
  page: {
    getFilterState?(): Promise<Array<{ id: string }>>;
    /** The Map page's own URL state (mapBounds, liveVehicleIds, …). */
    get?(): Promise<Record<string, unknown>>;
    /** Navigate MyGeotab to a page with a state; resolves false when the user has no access to it. */
    go?(page: string, state?: object): Promise<boolean>;
    attach(eventName: string, handler: Handler): void;
    detach(eventName: string, handler?: Handler): void;
    active: boolean;
  };
}
