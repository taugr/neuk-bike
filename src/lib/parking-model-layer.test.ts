import { describe, expect, it, vi } from 'vitest';
import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map as LibreMap,
} from 'maplibre-gl';
import { MercatorCoordinate } from 'maplibre-gl';
import { pickParkingModel, syncParkingModels } from './parking-model-layer';
import { buildParkingModels } from './parking-models';

function setup(zoom = 18, offscreen = false) {
  const listeners = new Map<string, Set<() => void>>();
  let layer: CustomLayerInterface | undefined;
  const gl = {
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getUniformLocation: vi.fn((program, name) => ({ program, name })),
    createVertexArray: vi.fn(() => ({})),
    createBuffer: vi.fn(() => ({})),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    isProgram: vi.fn(() => true),
    useProgram: vi.fn(),
    bindVertexArray: vi.fn(),
    uniform2f: vi.fn(),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform3f: vi.fn(),
    uniform4f: vi.fn(),
    uniformMatrix4fv: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    depthFunc: vi.fn(),
    blendFunc: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    drawArrays: vi.fn(),
    depthMask: vi.fn(),
    deleteBuffer: vi.fn(),
    deleteVertexArray: vi.fn(),
    deleteProgram: vi.fn(),
    createTexture: vi.fn(() => ({})),
    deleteTexture: vi.fn(),
    activeTexture: vi.fn(),
    bindTexture: vi.fn(),
    texImage2D: vi.fn(),
    texParameteri: vi.fn(),
    generateMipmap: vi.fn(),
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
  };
  const context = gl as unknown as WebGL2RenderingContext;
  const map = {
    on(event: string, listener: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    off(event: string, listener: () => void) {
      listeners.get(event)?.delete(listener);
    },
    getLayer: () => layer,
    addLayer(value: CustomLayerInterface) {
      layer = value;
      layer.onAdd!(map as unknown as LibreMap, context);
    },
    getZoom: () => zoom,
    getPitch: () => 0,
    getBearing: () => 0,
    getCenter: () => ({ lng: -3.19, lat: 55.95 }),
    getCanvas: () => ({ clientWidth: 800, clientHeight: 600 }),
    queryTerrainElevation: vi.fn(
      (_position: [number, number]): number | null => 0,
    ),
    isMoving: vi.fn(() => false),
    triggerRepaint: vi.fn(),
  };
  const models = buildParkingModels([
    {
      id: 'test',
      name: 'Test parking',
      latitude: 55.95,
      longitude: -3.19,
      sourceId: 'osm',
      properties: { bicycle_pa: 'stands', covered: 'yes' },
    },
  ]);
  if (offscreen)
    models.push({
      ...models[0],
      point: { ...models[0].point, id: 'offscreen', longitude: -3.25 },
      longitude: -3.25,
    });
  syncParkingModels(map as unknown as LibreMap, models);
  const origin = MercatorCoordinate.fromLngLat([-3.19, 55.95]);
  return {
    gl,
    repaint: map.triggerRepaint,
    zoomTo: (value: number) => {
      zoom = value;
    },
    terrain: map.queryTerrainElevation,
    moving: map.isMoving,
    pick: (x: number, y: number) =>
      pickParkingModel(map as unknown as LibreMap, { x, y }),
    render: () => {
      // Top-down projection centred at the site, in CSS pixels at this zoom.
      const world = 512 * 2 ** zoom;
      const x = world / 400,
        y = -world / 300;
      layer!.render!(context, {
        defaultProjectionData: {
          mainMatrix: [
            x,
            0,
            0,
            0,
            0,
            y,
            0,
            0,
            0,
            0,
            -1,
            0,
            -x * origin.x,
            -y * origin.y,
            0,
            1,
          ],
        },
      } as unknown as CustomRenderMethodInput);
    },
    restore: () => {
      for (const listener of listeners.get('webglcontextrestored') ?? [])
        listener();
    },
    remove: () => layer!.onRemove!(map as unknown as LibreMap, context),
  };
}

describe('parking model GPU lifecycle', () => {
  it('uploads compact geometry, adds detail as it fills the screen and picks both versions', () => {
    const { gl, render, zoomTo, pick } = setup(17);
    render();
    const distant = gl.bufferData.mock.calls[0][1];
    const count = gl.drawArrays.mock.calls[0][2];
    expect(distant.byteLength).toBe(count * 20);
    expect(pick(400, 300)).toBe('test');
    expect(pick(16, 16)).toBeNull();
    zoomTo(18);
    render();
    expect(gl.drawArrays.mock.calls.at(-2)![2]).toBeGreaterThan(count * 2);
    expect(pick(400, 300)).toBe('test');
    const uploads = gl.bufferData.mock.calls.length;
    zoomTo(17);
    render();
    expect(gl.bufferData).toHaveBeenCalledTimes(uploads);
  });
  it('only samples placed models during a gesture and rechecks the whole set when it ends', () => {
    const { render, terrain, moving, pick } = setup(18, true);
    render();
    expect(terrain).toHaveBeenCalledTimes(2);
    moving.mockReturnValue(true);
    terrain.mockClear();
    render();
    expect(terrain).toHaveBeenCalledTimes(1);
    expect(pick(400, 300)).toBe('test');
    moving.mockReturnValue(false);
    terrain.mockClear();
    render();
    expect(terrain).toHaveBeenCalledTimes(2);
  });
  it('fits close-up models to gentle slopes without leaning the posts or following cliffs', () => {
    const { gl, render, terrain, zoomTo } = setup(18);
    terrain.mockImplementation(([lng, lat]) =>
      lng > -3.19 ? 0.51 : lat > 55.95 ? 20 : 0,
    );
    render();
    expect(terrain).toHaveBeenCalledTimes(1);
    expect(gl.uniformMatrix4fv.mock.lastCall![2][2]).toBeCloseTo(0, 12);
    vi.stubGlobal('Image', class {});
    try {
      zoomTo(19);
      render();
      const matrix = gl.uniformMatrix4fv.mock.lastCall![2];
      expect(matrix[2] / matrix[10]).toBeCloseTo(0.1);
      expect(matrix[6]).toBeCloseTo(0, 12);
      expect(matrix[8]).toBe(0);
      expect(matrix[9]).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('defers shader compilation and mesh uploads until model zoom', () => {
    const { gl, render, zoomTo } = setup(16);
    render();
    expect(gl.createProgram).not.toHaveBeenCalled();
    expect(gl.bufferData).not.toHaveBeenCalled();
    zoomTo(17);
    render();
    expect(gl.createProgram).toHaveBeenCalledTimes(1);
    expect(gl.drawArrays).toHaveBeenCalled();
  });

  it('reuses program, uniform locations and mesh buffers across frames', () => {
    const { gl, render } = setup();
    render();
    expect(gl.drawArrays).toHaveBeenCalled();
    const lookups = gl.getUniformLocation.mock.calls.length;
    const uploads = gl.bufferData.mock.calls.length;
    const attributeBindings = gl.vertexAttribPointer.mock.calls.length;
    expect(lookups).toBeGreaterThan(0);
    expect(uploads).toBeGreaterThan(0);
    render();
    render();
    expect(gl.isProgram).not.toHaveBeenCalled();
    expect(gl.createProgram).toHaveBeenCalledTimes(1);
    expect(gl.getUniformLocation).toHaveBeenCalledTimes(lookups);
    expect(gl.bufferData).toHaveBeenCalledTimes(uploads);
    expect(attributeBindings).toBeGreaterThan(0);
    expect(gl.vertexAttribPointer).toHaveBeenCalledTimes(attributeBindings);
  });

  it('requests one texture at close zoom and reuploads it after context recovery', () => {
    const image = {
      src: '',
      complete: false,
      naturalWidth: 0,
      onload: null as null | (() => void),
    };
    const createImage = vi.fn(function MockImage() {
      return image;
    });
    vi.stubGlobal('Image', createImage);
    vi.stubGlobal('window', new EventTarget());
    try {
      const { gl, zoomTo, render, repaint, restore, remove } = setup();
      render();
      expect(createImage).not.toHaveBeenCalled();
      expect(gl.texImage2D).toHaveBeenCalledTimes(1);
      const ordinaryDraws = gl.drawArrays.mock.calls.length;
      zoomTo(19);
      render();
      expect(gl.drawArrays).toHaveBeenCalledTimes(2 * ordinaryDraws + 1);
      // Until the image is ready, each foot keeps its local contact patch.
      expect(gl.drawArrays.mock.calls.at(-3)![2]).toBeGreaterThan(6);
      render();
      expect(createImage).toHaveBeenCalledTimes(1);
      expect(image.src).toBe('/textures/neuk-surfaces-v2.png');
      expect(gl.drawArrays).toHaveBeenCalled();
      expect(gl.generateMipmap).not.toHaveBeenCalled();
      image.naturalWidth = 48;
      render();
      expect(gl.generateMipmap).not.toHaveBeenCalled();
      image.complete = true;
      repaint.mockClear();
      image.onload!();
      expect(repaint).toHaveBeenCalledTimes(1);
      render();
      render();
      expect(gl.generateMipmap).toHaveBeenCalledTimes(1);
      expect(gl.drawArrays.mock.calls.at(-3)![2]).toBe(6);
      expect(gl.uniform1f).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'u_shadow_cell' }),
        1,
      );
      restore();
      render();
      expect(gl.generateMipmap).toHaveBeenCalledTimes(2);
      expect(createImage).toHaveBeenCalledTimes(1);
      remove();
      expect(gl.deleteTexture).toHaveBeenCalledTimes(1);
      expect(image.onload).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recreates handles after context restoration when the layer survives', () => {
    const { gl, render, restore, remove, repaint } = setup();
    render();
    const oldProgram = gl.createProgram.mock.results[0].value;
    const oldBuffers = gl.createBuffer.mock.results.map(({ value }) => value);
    const oldArrays = gl.createVertexArray.mock.results.map(
      ({ value }) => value,
    );
    const lookups = gl.getUniformLocation.mock.calls.length;
    const uploads = gl.bufferData.mock.calls.length;
    restore();
    render();
    const newProgram = gl.createProgram.mock.results[1].value;
    expect(newProgram).not.toBe(oldProgram);
    expect(gl.getUniformLocation).toHaveBeenCalledTimes(lookups * 2);
    expect(gl.bufferData).toHaveBeenCalledTimes(uploads * 2);
    expect(gl.useProgram).toHaveBeenLastCalledWith(newProgram);
    expect(gl.uniformMatrix4fv.mock.lastCall?.[0].program).toBe(newProgram);
    expect(gl.uniformMatrix4fv.mock.lastCall?.[0].name).toBe('u_matrix');
    render();
    expect(gl.createProgram).toHaveBeenCalledTimes(2);
    expect(gl.isProgram).not.toHaveBeenCalled();
    remove();
    expect(gl.deleteProgram).toHaveBeenCalledWith(newProgram);
    expect(gl.deleteVertexArray).toHaveBeenCalledTimes(oldArrays.length);
    for (const array of oldArrays)
      expect(
        gl.deleteVertexArray.mock.calls.some(([value]) => value === array),
      ).toBe(false);
    for (const buffer of oldBuffers)
      expect(
        gl.deleteBuffer.mock.calls.some(([value]) => value === buffer),
      ).toBe(false);
    // Removal detaches the listener; future restoration does not wake this layer.
    repaint.mockClear();
    restore();
    expect(repaint).not.toHaveBeenCalled();
  });
});
